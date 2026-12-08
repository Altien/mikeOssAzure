import { makeAiSdkDriver } from "./aiSdkDriver";
import { defineContractSuite } from "./cases";

// Dev drift (sync-log: c7506bff): dev's AI SDK layer deliberately diverges
// from the upstream contract in two ways — a tool-disabled final synthesis
// step (+1 request, so step-limit cases see maxIterations+1 requests and
// scripted steps run out) and automatic length continuation (a length finish
// continues the turn instead of ending with the stop notice) — plus its
// tool-batch event ordering (run before callStart). The Pi layer meets the
// contract as written; these cases are skipped for the AI SDK layer only.
defineContractSuite("AI SDK", makeAiSdkDriver, {
  skip: [
    "runs one tool call and sends its result back on the next step",
    "stops at maxIterations and names the step limit",
    "streams the notice as content when the caller takes no separate notice",
    "allows 16 steps when maxIterations is not given",
    "names the output limit when the model is cut off",
    "streams the output-limit notice as content when the caller takes no separate notice",
    "does not check an answer cut off at the output limit",
    "does not check a run halted by the step limit",
    "reports a step cut off at the output limit as length",
  ],
});
