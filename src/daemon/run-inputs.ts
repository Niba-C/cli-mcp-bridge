import { ZBridgeError } from "../contracts/errors.ts";
import { newId, type InputRequestId, type RunId } from "../contracts/ids.ts";
import { isAnswerRepresentable, type InputAnswer, type QuestionSchema } from "../contracts/input.ts";
import type { BridgeStore } from "../storage/store.ts";

interface PendingInput {
  readonly inputRequestId: InputRequestId;
  readonly question: QuestionSchema;
  readonly expiresAt: string;
}

/** An answer belongs to one live question and is never a tool approval. */
export class RunInputs {
  private readonly store: BridgeStore;
  private readonly pending = new Map<RunId, {
    readonly request: PendingInput;
    readonly resolve: (answer: InputAnswer | "unsupported") => void;
  }>();

  constructor(store: BridgeStore) {
    this.store = store;
  }

  get(runId: RunId): PendingInput | null {
    return this.pending.get(runId)?.request ?? null;
  }

  wait(runId: RunId, question: QuestionSchema): Promise<InputAnswer | "unsupported"> {
    const run = this.store.runs.require(runId);
    if (run.state !== "running" || this.pending.has(runId) || Date.parse(run.deadlineAt) <= Date.parse(this.store.now())) {
      return Promise.resolve("unsupported");
    }
    const request = { inputRequestId: newId("input"), question, expiresAt: run.deadlineAt };
    const transition = this.store.transitionRun(runId, "waiting_input", {
      payload: { inputRequestId: request.inputRequestId },
    });
    if (!transition.accepted) return Promise.resolve("unsupported");
    return new Promise((resolve) => this.pending.set(runId, { request, resolve }));
  }

  answer(runId: RunId, inputRequestId: InputRequestId, answer: InputAnswer): void {
    const pending = this.pending.get(runId);
    if (pending?.request.inputRequestId !== inputRequestId || this.store.runs.require(runId).state !== "waiting_input" ||
      Date.parse(pending.request.expiresAt) <= Date.parse(this.store.now())) {
      throw new ZBridgeError("NOT_FOUND", "该轮次已无此待回答的问题");
    }
    if (!isAnswerRepresentable(pending.request.question, answer) || new Set(answer.selections).size !== answer.selections.length) {
      throw new ZBridgeError("INPUT_ANSWER_UNREPRESENTABLE", "答案必须符合当前问题给出的选项及选择数量");
    }
    this.store.transitionRun(runId, "running", { payload: { inputRequestId } });
    this.pending.delete(runId);
    pending.resolve(answer);
  }

  cancel(runId: RunId): void {
    const pending = this.pending.get(runId);
    this.pending.delete(runId);
    pending?.resolve("unsupported");
  }
}
