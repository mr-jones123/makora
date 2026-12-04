// The reader's words for agent_retry.tla, for the statechart skill: each state and step as the user of spawn(...,
// retry=N) sees it. Draw the chart with
//   skills/statechart/scripts/statechart specs/agent-retry/agent_retry.tla --config specs/agent-retry/code.cfg \
//     --view specs/agent-retry/view.mjs --out /tmp/agent-retry-chart

export const title = "A child with host checks and retry=2";

const working = (v) => {
  if (v.record === "stopped") return "Parent stopped it mid-run";
  if (v.attempt === 1) return "Child works on its task";
  return v.spent ? "Child works on a retry, budget already spent" : "Child works on a retry, with the failures";
};

export const state = (v) => {
  switch (v.phase) {
    case "run":
      return working(v);
    case "settle":
      if (v.final === "stopped") return "Run ended by a stop or a limit";
      return v.memo === "none" ? "Host runs the checks" : v.memo === "pass" ? "Checks passed" : "Checks failed";
    case "queue":
    case "start":
      return v.record === "queued" ? "Queued to run again" : "Stopped before the retry started";
    case "report":
      return "Parent is told the result";
    default:
      return "Finished";
  }
};

export const step = (action, from, to) => {
  switch (action) {
    case "RunEnds":
      return "the child gives its answer";
    case "Limit":
      return "its time or cost limit hits";
    case "Stop":
      return "the parent stops it";
    case "SeeStop":
      return "the host sees the stop";
    case "Judge":
      return to.memo === "pass" ? "the checks pass" : "the checks fail";
    case "Rejudge":
      return "makora restarts and runs the checks again";
    case "SettleCommit":
      if (to.phase === "queue") return from.spent ? "send it the failures [budget spent]" : "send it the failures [retries left]";
      if (from.record !== "running") return "nothing to record [the parent stopped it]";
      if (from.final === "stopped") return "record it as stopped";
      return from.memo === "pass" ? "record it as done, verified" : "record checks failed [no retries left, or budget spent]";
    case "Queue":
      return "it keeps its running slot";
    case "Start":
      return to.phase === "run" ? "the retry starts" : "give its slot back";
    case "Report":
      return "the parent gets one result";
    default:
      return null;
  }
};

export const group = (v) => {
  if (v.phase === "settle") return v.final === "stopped" ? "stopped" : "checking";
  if (v.phase === "report" || v.phase === "end") return "finished";
  if (v.record === "stopped") return "stopped";
  return v.phase === "run" && v.attempt === 1 ? "working" : "retrying";
};

export const colors = { working: "blue", checking: "purple", retrying: "orange", stopped: "pink", finished: "teal" };
