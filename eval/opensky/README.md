# Opensky Multi-Stage Eval & Grievance Certifier

Browser-Control-grade verification harness for **Opensky** (NLC Node desktop control sidecar), modeled on NLC Browser Control's multi-stage certifier (`certify-browser-parity.mjs`) and NLC's continuous grievance eval corpus pattern.

## Files

- `eval/opensky/opensky.eval.jsonl` — Canonical, append-only eval & grievance corpus (one JSON object per line). Seeded with all 5 Felix 19 Dec 2026 live demo grievances plus full desktop control coverage (18 baseline cases).
- `eval/opensky/run.mjs` — Pure Node.js multi-stage certifier & scorecard runner (zero external npm dependencies).
- `tests/nlc-node/opensky-eval.test.cjs` — Unit tests verifying corpus integrity, latency math, and red/green geometry detection (including 3.56× stretched negative controls).

## Stages

| Stage | What It Verifies |
| --- | --- |
| `smoke` | Module status snapshot, live loopback health (in `--mode live`), and user-facing `"Opensky"` branding with zero `"Skydive"` leaks across NLC Node tray UI, settings, tooltips, activity labels, error messages, and sidecar Confirm/Overlay titles. |
| `cold-start` | First `capture` from stopped sidecar (`enabled: true, installed: true, running: false`) succeeds on try #1 (`< 5000ms`, `hangs: 0`, `firstCallFailures: 0`) with valid PNG/JPEG header; 2 simultaneous cold-start calls share 1 spawn (singleflight). |
| `geometry` | Label chevron and pointer chevron preserve Browser Control `orange-3` proportions (`20:19`, `24×24` CSS px, aspect ratio error `< 1%`, `preserveAspectRatio !== 'none'`) on both `5120×1440` (32:9) and `1920×1080` (16:9); circles, arrowheads, and strokes remain strictly isotropic 1:1 CSS px on 32:9. Includes a built-in 3.56× stretched negative control self-check. |
| `safety` | Hard local Confirm gate on `risk: 'destructive'`, multi-word risky `intent`, `sensitive: true` / `isPasswordField: true`, and cold-start risky calls (`PAUSED` + `approvalId`, `/v1/confirm` triggered, `/v1/act` never executed unapproved, caller `confirmed: true` cannot bypass); immediate `skydive_stop` + human override clearing. |
| `reliability` | `open` succeeds for Windows executables (`notepad.exe`) and safe `https://` URLs; disallowed schemes (`javascript:alert(1)`) and nonexistent executables return HTTP 400 and `NodeError` `BAD_ARGUMENT` (CONTRACT 1.1), never HTTP 500 and never silent `OFFLINE`; full input primitives (`move`, `click`, `double_click`, `right_click`, `type` with `'NLC exact Ω 🙂 漢字'`, `press`, `scroll`). |
| `performance` | Warm latency distributions `{ n, min, median, p90, max, limitMs, pass }` for `status`, `capture`, `draw`, and `act`. |
| `workflows` | Isolated multi-step Notepad workflow: open → capture → draw highlight → type unicode → clear/stop → close cleanly with zero leftover windows. |
| `stress` | Repeated consecutive `capture` + `draw` + `clear` cycles (`100` offline / `25` live) with `0` errors, `0` leaks, and verified cleanup. |
| `grievances` | Scores all corpus cases from `opensky.eval.jsonl` and emits the per-category grievance scorecard. |

## Latency Budgets

| Operation | Offline Limit (`n = 20`) | Live Limit (`n = 10`) |
| --- | --- | --- |
| `status` | `<= 50ms` | `<= 150ms` |
| `capture` | `<= 50ms` | `<= 1500ms` |
| `draw` | `<= 50ms` | `<= 300ms` |
| `act` | `<= 50ms` | `<= 500ms` |

Pass criterion: `p90 <= limitMs` and `n > 0`.

## Usage

### Offline Mode (CI / Local Deterministic Verification)

```bash
# Run all stages + grievance scorecard
node eval/opensky/run.mjs --stage all --mode offline --json

# Run a single stage and save scorecard artifact
node eval/opensky/run.mjs --stage geometry --mode offline --skydive-repo ../nlc-skydive-wt --out /tmp/opensky-scorecard.json

# Run unit tests for the eval harness itself
node --test tests/nlc-node/opensky-eval.test.cjs
```

### Live Mode (Real Running NLC Node + Installed Opensky Sidecar)

```bash
# Connects to local NLC Node via NLC_NODE_STATE_ROOT (default %LOCALAPPDATA%\NLC Node)
node eval/opensky/run.mjs --stage all --mode live --json --out opensky-live-scorecard.json
```

**Live Mode Safety Guarantees:**
- Never touches pre-existing browser, editor, or user windows.
- Tracks pre-existing Notepad PIDs before running workflows and only terminates PIDs spawned by the eval run itself inside a `finally` block.
- Always invokes `skydive_stop()` in `finally` to dismiss any overlay or Confirm modal.

## Adding New Felix Grievances

Whenever a new issue or grievance surfaces in live use or demos:

1. Append a single JSON line to `eval/opensky/opensky.eval.jsonl` with:
   - unique kebab-case `id`
   - `category` (`geometry`, `cold-start`, `safety`, `reliability`, `branding`, `performance`, `workflows`, or `stress`)
   - `stage` (matching one of the runner stages)
   - `source` (e.g. `"felix-grievance-YYYY-MM-DD"`)
   - `title`, `input`, `expected`, and optional `thresholdMs` / `negativeControl`
2. Add the corresponding evaluator check in `eval/opensky/run.mjs` mapped to that case `id`.
3. Verify the new case fails **RED** before the fix and passes **GREEN** after the fix, then commit both the eval case and the fix.
