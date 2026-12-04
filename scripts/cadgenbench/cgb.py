#!/usr/bin/env python3
"""Local CADGenBench runner for ShapeItUp.

Drives Claude Code + the ShapeItUp MCP server on CADGenBench generation
fixtures, then scores the STEP outputs with the official `cadgenbench` scorer.

The official ground truth is private, so local scores use a PROXY ground
truth: for each fixture, the best publicly scored candidate in the
leaderboard's submissions dataset (CC-BY-4.0). The proxy has no interface
jigs, so the scorer's interface axis drops out and its weight is redistributed
over shape (0.4) and topology (0.2). Read docs/benchmarks/cadgenbench.md
before quoting any number from here.

    scripts/cadgenbench/setup.sh                    # once: scorer venv
    PY=~/.cache/shapeitup-cadgenbench/venv/bin/python
    $PY scripts/cadgenbench/cgb.py fetch 105 117    # inputs + proxy GT
    $PY scripts/cadgenbench/cgb.py run --run r1 105 117
    $PY scripts/cadgenbench/cgb.py score r1
    $PY scripts/cadgenbench/cgb.py calibrate <submission_id> 105 117

Needs `pnpm build:mcp` first (the runner uses this checkout's MCP server).
Nothing here uploads anything: submitting to the leaderboard is a manual step.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
import zipfile
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
CGB_HOME = Path(os.environ.get("CGB_HOME", Path.home() / ".cache" / "shapeitup-cadgenbench"))
DATA = CGB_HOME / "data"  # laid out as CADGENBENCH_DATA_DIR expects: inputs/ + gt/
RESULTS = CGB_HOME / "results"
WORK = CGB_HOME / "work"

DATA_REPO = "HuggingAI4Engineering/cadgenbench-data"
SUBMISSIONS_REPO = "HuggingAI4Engineering/cadgenbench-submissions"

# Public, manually validated rows shown next to every local result. Their
# scores are OFFICIAL (real GT, interface axis included), so they are context,
# not a like-for-like comparison: use `calibrate` for that.
REFERENCES = {
    "build123d-mcp+Opus5.5": "pzfreo_build123d-mcp-0-3-85-mcp-server-claude-o_20260924-101549",
    "Godela": "godela_godela_20260915-045120",
}

# Fixtures where the official score disagrees with the proxy for reasons the
# proxy cannot see. 149: Godela's and build123d-mcp's parts match the 0.992
# proxy to IoU ~0.99, but score IoU ~0.70 officially (see the report, §4.1).
SCORER_OUTLIERS = {"149"}

SHAPEITUP_TOOLS = [
    "create_shape", "modify_shape", "read_shape", "open_shape", "list_shapes",
    "delete_shape", "validate_syntax", "preview_shape", "tune_params",
    "get_api_reference", "render_preview", "get_preview", "get_render_status",
    "preview_finder", "verify_shape", "describe_geometry", "export_shape",
]
# Assembly, viewer and simulation tools: irrelevant to a single-part drawing,
# so they are removed from the agent's context rather than merely unapproved.
SHAPEITUP_HIDDEN = [
    "check_collisions", "check_stack", "clear_params", "close_viewer",
    "list_installed_apps", "open_viewer", "run_simulation", "set_render_mode",
    "setup_shape_project", "sweep_check", "toggle_dimensions", "validate_joints",
]


# --------------------------------------------------------------------------
# fetch
# --------------------------------------------------------------------------


def cmd_fetch(args: argparse.Namespace) -> int:
    from huggingface_hub import HfApi, snapshot_download

    api = HfApi()
    data_rev = api.dataset_info(DATA_REPO).sha
    sub_rev = api.dataset_info(SUBMISSIONS_REPO).sha
    snap = Path(snapshot_download(
        DATA_REPO, repo_type="dataset", revision=data_rev,
        allow_patterns=[f"{s}/*" for s in args.samples],
    ))
    rows = _download_leaderboard(sub_rev)

    for sample in args.samples:
        src = snap / sample
        if not (src / "description.yaml").exists():
            print(f"{sample}: not in {DATA_REPO}", file=sys.stderr)
            continue
        if _task_type(src) == "editing":
            print(f"{sample}: editing fixture, skipped (ShapeItUp cannot import STEP yet)")
            continue
        dst = DATA / "inputs" / sample
        shutil.rmtree(dst, ignore_errors=True)
        shutil.copytree(src, dst)

        best = _best_public_candidate(rows, sample)
        if best is None or best["cad_score"] < args.min_proxy_score:
            got = "none" if best is None else f"{best['cad_score']:.3f}"
            print(f"{sample}: best public candidate {got} < {args.min_proxy_score}; no proxy GT, cannot score")
            continue
        gt = DATA / "gt" / sample
        gt.mkdir(parents=True, exist_ok=True)
        _extract_candidate(best["submission_id"], sample, gt / "ground_truth.step", sub_rev)
        (gt / "proxy.json").write_text(json.dumps({
            "proxy_for": "private ground truth (HuggingAI4Engineering/cadgenbench-data-gt)",
            "source_submission": best["submission_id"],
            "source_submission_name": best["submission_name"],
            "source_official_cad_score": best["cad_score"],
            "submissions_revision": sub_rev,
            "license": "CC-BY-4.0 (cadgenbench-submissions)",
        }, indent=2))
        print(f"{sample}: inputs + proxy GT from {best['submission_name']!r} (official {best['cad_score']:.3f})")

    (DATA / "revisions.json").write_text(json.dumps(
        {"data": data_rev, "submissions": sub_rev, "fetched_at": _now()}, indent=2,
    ))
    return 0


def _download_leaderboard(revision: str) -> list[dict]:
    from huggingface_hub import hf_hub_download

    path = hf_hub_download(SUBMISSIONS_REPO, "results.jsonl", repo_type="dataset", revision=revision)
    DATA.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(path, DATA / "results.jsonl")
    return _leaderboard()


def _leaderboard() -> list[dict]:
    path = DATA / "results.jsonl"
    if not path.exists():
        sys.exit("No leaderboard snapshot; run `cgb.py fetch` first.")
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def _best_public_candidate(rows: list[dict], sample: str) -> dict | None:
    best = None
    for row in rows:
        if row.get("status") != "completed":
            continue
        entry = (row.get("per_sample_scores") or {}).get(sample) or {}
        score = entry.get("cad_score")
        if entry.get("status") != "valid" or score is None:
            continue
        if best is None or score > best["cad_score"]:
            best = {"submission_id": row["submission_id"],
                    "submission_name": row["submission_name"], "cad_score": score}
    return best


def _extract_candidate(submission_id: str, sample: str, dest: Path, revision: str) -> None:
    from huggingface_hub import hf_hub_download

    zpath = hf_hub_download(
        SUBMISSIONS_REPO, f"submissions/{submission_id}.zip",
        repo_type="dataset", revision=revision,
    )
    pattern = re.compile(rf"(^|/){re.escape(sample)}/output\.(step|stp)$")
    with zipfile.ZipFile(zpath) as z:
        names = [n for n in z.namelist() if pattern.search(n)]
        if not names:
            raise FileNotFoundError(f"{sample}/output.step not in {submission_id}.zip")
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(z.read(names[0]))


# --------------------------------------------------------------------------
# run
# --------------------------------------------------------------------------


def cmd_run(args: argparse.Namespace) -> int:
    server = REPO / "packages" / "mcp-server" / "dist" / "index.js"
    if not server.exists():
        sys.exit(f"{server} missing; run `pnpm build:mcp` first.")
    claude = shutil.which("claude")
    if not claude:
        sys.exit("`claude` (Claude Code) is not on PATH.")

    run_dir = RESULTS / args.run
    run_dir.mkdir(parents=True, exist_ok=True)
    template = (HERE / "prompt_generation.md").read_text()
    meta = {
        "run": args.run,
        "model": args.model,
        "effort": args.effort,
        "timeout_min": args.timeout_min,
        "budget_min": args.budget_min,
        "shapeitup_commit": _git("rev-parse", "HEAD"),
        "shapeitup_dirty": bool(_git("status", "--porcelain")),
        "mcp_server_version": json.loads((REPO / "packages/mcp-server/package.json").read_text())["version"],
        "claude_version": subprocess.run([claude, "--version"], capture_output=True, text=True).stdout.strip(),
        "credential_source": "anthropic-api-key" if os.environ.get("ANTHROPIC_API_KEY") else "claude-subscription",
        "prompt_sha256": hashlib.sha256(template.encode()).hexdigest(),
        "started_at": _now(),
        "samples": args.samples,
    }
    (run_dir / "run_meta.json").write_text(json.dumps(meta, indent=2))

    def one(sample: str) -> None:
        try:
            _run_fixture(sample, args, claude, server, template, run_dir)
        except Exception as exc:  # one fixture never aborts the sweep
            print(f"{sample}: runner error {type(exc).__name__}: {exc}", file=sys.stderr)

    with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as ex:
        list(ex.map(one, args.samples))
    return 0


def _run_fixture(sample, args, claude, server, template, run_dir) -> None:
    inputs = DATA / "inputs" / sample
    if not (inputs / "description.yaml").exists():
        print(f"{sample}: no inputs; run `cgb.py fetch {sample}` first", file=sys.stderr)
        return
    desc = _description(inputs)
    if desc.get("task_type") == "editing":
        print(f"{sample}: editing fixture, skipped")
        return

    work = WORK / args.run / sample
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True)
    images = [f for f in desc.get("input_files", ["input.png"]) if f.endswith(".png")]
    for name in images:
        shutil.copyfile(inputs / name, work / name)

    # The MCP server picks its storage dir (and the VS Code workspace that
    # relative paths resolve against) from $HOME. A private HOME keeps a
    # benchmark agent from writing into whatever VS Code window is open.
    home = work / ".home"
    home.mkdir()
    (work / "mcp.json").write_text(json.dumps({"mcpServers": {"shapeitup": {
        "command": shutil.which("node") or "node",
        "args": [str(server)],
        "env": {"HOME": str(home)},
    }}}, indent=2))

    output = work / "output.step"
    prompt = (template
              .replace("{DESCRIPTION}", str(desc.get("description", "")).strip())
              .replace("{WORKDIR}", str(work))
              .replace("{IMAGES}", ", ".join(f"`{n}`" for n in images))
              .replace("{OUTPUT}", str(output))
              .replace("{BUDGET_MIN}", str(args.budget_min)))
    (work / "prompt.txt").write_text(prompt)

    cmd = [
        claude, "-p", prompt,
        "--model", args.model,
        "--output-format", "stream-json", "--verbose",
        "--mcp-config", str(work / "mcp.json"), "--strict-mcp-config",
        "--tools", "Read,Bash",
        "--allowedTools", "Read", "Bash(sips:*)", *[f"mcp__shapeitup__{t}" for t in SHAPEITUP_TOOLS],
        "--disallowedTools", *[f"mcp__shapeitup__{t}" for t in SHAPEITUP_HIDDEN],
        "--permission-mode", "dontAsk",
        "--setting-sources", "local",
        "--disable-slash-commands",
        "--no-session-persistence",
    ]
    if args.effort:
        cmd += ["--effort", args.effort]
    # Load the MCP tool schemas up front instead of behind ToolSearch: the
    # toolset is fixed, and deferral only costs the agent lookup turns.
    env = {**os.environ, "ENABLE_TOOL_SEARCH": "false"}

    print(f"{sample}: started ({work})", flush=True)
    t0 = time.monotonic()
    timed_out = False
    with open(work / "stream.jsonl", "w") as out, open(work / "stderr.txt", "w") as err:
        proc = subprocess.Popen(cmd, cwd=work, env=env, stdout=out, stderr=err, start_new_session=True)
        try:
            proc.wait(timeout=args.timeout_min * 60)
        except subprocess.TimeoutExpired:
            timed_out = True
            _kill_group(proc)
    wall_s = time.monotonic() - t0

    stats = _stream_stats(work / "stream.jsonl")
    dest = run_dir / sample
    shutil.rmtree(dest, ignore_errors=True)
    (dest / "agent").mkdir(parents=True)
    if output.exists():
        shutil.copyfile(output, dest / "output.step")
    for f in [*work.glob("*.shape.ts"), work / "prompt.txt", work / "stream.jsonl"]:
        shutil.copyfile(f, dest / "agent" / f.name)
    agent = {"sample": sample, "exit_code": proc.returncode, "timed_out": timed_out,
             "wall_s": round(wall_s, 1), "has_output": output.exists(), **stats}
    (dest / "agent.json").write_text(json.dumps(agent, indent=2))
    cost = f"${stats['cost_usd']:.2f}" if stats.get("cost_usd") is not None else "$?"
    print(f"{sample}: done in {wall_s / 60:.1f} min, {stats.get('num_turns')} turns, {cost}, "
          f"output={'yes' if output.exists() else 'NO'}{' (timed out)' if timed_out else ''}", flush=True)


def _kill_group(proc: subprocess.Popen) -> None:
    for sig, grace in ((signal.SIGTERM, 15), (signal.SIGKILL, 5)):
        try:
            os.killpg(proc.pid, sig)
        except ProcessLookupError:
            return
        try:
            proc.wait(timeout=grace)
            return
        except subprocess.TimeoutExpired:
            continue


def _stream_stats(path: Path) -> dict:
    """Cost, turns and tool-call counts from a `claude -p` stream-json log."""
    tools: Counter[str] = Counter()
    result: dict = {}
    for line in path.read_text().splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if event.get("type") == "assistant":
            for block in event.get("message", {}).get("content", []):
                if block.get("type") == "tool_use":
                    tools[block.get("name", "?").removeprefix("mcp__shapeitup__")] += 1
        elif event.get("type") == "result":
            result = event
    usage = result.get("usage") or {}
    return {
        "result_subtype": result.get("subtype"),
        "is_error": result.get("is_error"),
        "num_turns": result.get("num_turns"),
        "duration_ms": result.get("duration_ms"),
        "cost_usd": result.get("total_cost_usd"),
        "usage": {k: usage.get(k) for k in (
            "input_tokens", "output_tokens",
            "cache_creation_input_tokens", "cache_read_input_tokens",
        )},
        "tool_calls": dict(tools.most_common()),
    }


# --------------------------------------------------------------------------
# score / calibrate
# --------------------------------------------------------------------------


def cmd_score(args: argparse.Namespace) -> int:
    run_dir = RESULTS / args.run
    if not run_dir.is_dir():
        sys.exit(f"No run at {run_dir}")
    env = {**os.environ, "CADGENBENCH_DATA_DIR": str(DATA)}
    env.pop("CADGENBENCH_DATA_REPO", None)
    env.pop("CADGENBENCH_DATA_GT_REPO", None)
    scorer = Path(sys.executable).parent / "cadgenbench"
    proc = subprocess.run(
        [str(scorer), "evaluate", str(run_dir), "--workers", str(args.workers)], env=env,
    )
    table = _summary(run_dir)
    (run_dir / "summary.md").write_text(table)
    print()
    print(table)
    return proc.returncode


def cmd_calibrate(args: argparse.Namespace) -> int:
    """Score a public submission's candidates against the proxy GT.

    Puts proxy scores next to the official ones for the same files, which is
    the only way to tell how far the proxy drifts from the real leaderboard.
    """
    rows = {r["submission_id"]: r for r in _leaderboard()}
    row = rows.get(args.submission)
    if row is None:
        sys.exit(f"{args.submission} not in the leaderboard snapshot")
    revision = json.loads((DATA / "revisions.json").read_text())["submissions"]
    run = args.run or "ref-" + re.sub(r"[^a-z0-9]+", "-", row["submission_name"].lower()).strip("-")[:48]
    run_dir = RESULTS / run
    for sample in args.samples:
        dest = run_dir / sample
        shutil.rmtree(dest, ignore_errors=True)
        _extract_candidate(args.submission, sample, dest / "output.step", revision)
    (run_dir / "ref.json").write_text(json.dumps({
        "submission_id": args.submission,
        "submission_name": row["submission_name"],
        "official": {s: (row["per_sample_scores"] or {}).get(s, {}).get("cad_score") for s in args.samples},
    }, indent=2))
    print(f"Calibration run: {run_dir}")
    return cmd_score(argparse.Namespace(run=run, workers=args.workers))


def _summary(run_dir: Path) -> str:
    rows = {r["submission_id"]: r for r in _leaderboard()}
    ref = json.loads((run_dir / "ref.json").read_text()) if (run_dir / "ref.json").exists() else None
    head = ["sample", "status", "proxy CAD", "shape", "F1", "IoU", "topo"]
    head += ["official (same file)"] if ref else ["agent $", "min", "turns"]
    head += [f"{name} (official)" for name in REFERENCES]
    lines = ["| " + " | ".join(head) + " |", "|" + "---|" * len(head)]
    proxy_scores, official_scores, clean_scores = [], [], []

    for fixture in sorted(d for d in run_dir.iterdir() if d.is_dir()):
        result = _read_json(fixture / "result.json")
        gt_metrics = result.get("gt_metrics") or {}
        topo = (result.get("topology_metrics") or {}).get("score")
        cad = result.get("cad_score")
        status = result.get("status", "not scored")
        if status == "invalid":
            reasons = (result.get("validation") or {}).get("topology_errors") or []
            status = "invalid: " + "; ".join(map(str, reasons))[:80]
        if cad is not None:
            proxy_scores.append(cad)
            if fixture.name not in SCORER_OUTLIERS:
                clean_scores.append(cad)
        name = fixture.name + (" †" if fixture.name in SCORER_OUTLIERS else "")
        cells = [name, status, _f(cad),
                 _f(gt_metrics.get("shape_similarity_score")),
                 _f(gt_metrics.get("shape_surface_distance_f1")),
                 _f(gt_metrics.get("shape_volume_iou")), _f(topo)]
        if ref:
            official = ref["official"].get(fixture.name)
            if official is not None:
                official_scores.append(official)
            cells.append(_f(official))
        else:
            agent = _read_json(fixture / "agent.json")
            cells += [_f(agent.get("cost_usd"), 2), _f((agent.get("wall_s") or 0) / 60, 1),
                      _f(agent.get("num_turns"), 0)]
        for sid in REFERENCES.values():
            entry = ((rows.get(sid) or {}).get("per_sample_scores") or {}).get(fixture.name) or {}
            cells.append(_f(entry.get("cad_score")))
        lines.append("| " + " | ".join(cells) + " |")

    n = len(proxy_scores)
    lines.append("")
    lines.append(f"Mean proxy CAD score over {n} scored fixtures: {_f(sum(proxy_scores) / n if n else None)}"
                 " (missing/invalid count as 0).")
    if len(clean_scores) != n:
        lines.append(f"Excluding † scorer outliers ({len(clean_scores)} fixtures): "
                     f"{_f(sum(clean_scores) / len(clean_scores) if clean_scores else None)}.")
    if ref and official_scores:
        lines.append(f"Mean official CAD score of the same files: {_f(sum(official_scores) / len(official_scores))}.")
    lines.append("Proxy CAD = (0.4*shape + 0.2*topology) / 0.6 against the best public candidate; "
                 "the official score also weighs interface match 0.4 against the private GT.")
    return "\n".join(lines) + "\n"


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------


def _description(fixture_dir: Path) -> dict:
    import yaml

    return yaml.safe_load((fixture_dir / "description.yaml").read_text()) or {}


def _task_type(fixture_dir: Path) -> str:
    return str(_description(fixture_dir).get("task_type") or "generation")


def _read_json(path: Path) -> dict:
    try:
        return json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return {}


def _f(value, digits: int = 3) -> str:
    return "" if value is None else f"{value:.{digits}f}"


def _git(*argv: str) -> str:
    return subprocess.run(["git", *argv], cwd=REPO, capture_output=True, text=True).stdout.strip()


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("fetch", help="Download fixture inputs and build proxy ground truth.")
    p.add_argument("samples", nargs="+")
    p.add_argument("--min-proxy-score", type=float, default=0.95,
                   help="Only use a public candidate as proxy GT if its official CAD score is at least this.")
    p.set_defaults(fn=cmd_fetch)

    p = sub.add_parser("run", help="Run Claude + ShapeItUp MCP on generation fixtures.")
    p.add_argument("samples", nargs="+")
    p.add_argument("--run", required=True, help="Run name; results go to $CGB_HOME/results/<run>.")
    p.add_argument("--model", default="claude-opus-5-5")
    p.add_argument("--effort", default=None, help="low|medium|high|xhigh|max (Claude Code --effort).")
    p.add_argument("--jobs", type=int, default=2, help="Fixtures run in parallel.")
    p.add_argument("--budget-min", type=int, default=20, help="Soft time budget stated in the prompt.")
    p.add_argument("--timeout-min", type=int, default=40, help="Hard kill per fixture.")
    p.set_defaults(fn=cmd_run)

    p = sub.add_parser("score", help="Score a run with the official scorer against the proxy GT.")
    p.add_argument("run")
    p.add_argument("--workers", type=int, default=4)
    p.set_defaults(fn=cmd_score)

    p = sub.add_parser("calibrate", help="Score a public submission against the proxy GT.")
    p.add_argument("submission", help="submission_id from the leaderboard's results.jsonl")
    p.add_argument("samples", nargs="+")
    p.add_argument("--run", default=None)
    p.add_argument("--workers", type=int, default=4)
    p.set_defaults(fn=cmd_calibrate)

    args = parser.parse_args()
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
