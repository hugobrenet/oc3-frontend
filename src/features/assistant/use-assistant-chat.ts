import { useCallback, useEffect, useRef, useState } from "react";
import { EventType } from "@ag-ui/core";
import {
  AGENT_TOOLS,
  AssistantError,
  MAX_PROMPT_BYTES,
  type Args,
  type AssistantClient,
  type Capabilities,
  type Confirmation,
  type Conversation,
  type Feedback,
  type FeedbackInput,
  type HeldMessage,
  type Model,
  type RunEvent,
  type RunResult,
  type RunSpan,
  type Skill,
  type SnapshotMessage,
  type Step,
  type StoredMessage,
  type ToolResult,
} from "./assistant-client";
import { withClockOf, type InterfaceEntry } from "./interface-context";

export type MessageStatus =
  "running" | "completed" | "awaiting_confirmation" | "stopped" | "failed";

/**
 * A message of the transcript. An answer of the agent is one message per turn: it
 * holds the AG-UI messages of the turn (`messageIds`), which tell the agent this
 * page is in phase, and the text message last streamed into it (`textId`).
 * `steps` are the calls of its tools; `runs` the runs of its turn, on the clock
 * of the agent; `liveSince` the time, on the clock of the page, the running one
 * started at, for its live timer.
 */
export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  turnId?: string;
  createdAt?: string;
  status: MessageStatus;
  steps: Step[];
  /** Steps the agent left out of the history, past its bound. */
  stepsOmitted: number;
  runs: RunSpan[];
  liveSince: number | null;
  usage: { totalTokens: number } | null;
  messageIds: string[];
  textId: string;
  /** On a message of the user, the skill it asked. */
  skill?: string;
}

/** The call the conversation waits on, with the answer of the turn it belongs to, if shown. */
export type ChatConfirmation = Confirmation & {
  conversationId: string;
  assistantId: string | null;
};

/** The feedback of the user on a turn, as stored, and the request on its way. */
export interface Rating {
  feedback: Feedback | null;
  pending: boolean;
  error: unknown;
}

/** The operation running: one at a time, feedback aside. */
export type Pending =
  | ""
  | "loading"
  | "creating"
  | "resuming"
  | "history"
  | "renaming"
  | "deleting"
  | "turn"
  | "confirming"
  | "previewing";

/** What the page tells beside an error: a turn stopped, being stopped, a thread given in part. */
export type Notice = "" | "stopped" | "stopping" | "partial";

/** The message the user queued, for the conversation shown then (null: the one a send creates). */
export interface Queued {
  conversationId: string | null;
  text: string;
  /** The context of the page it was asked from, which it goes with. */
  context: readonly InterfaceEntry[];
  /** The model chosen when it was queued, which it goes on; the one chosen when it goes if none. */
  model?: string;
  /** The skill asked, kept apart from the words: its prompt is made as it goes (`promptOf`). */
  skill?: string;
}

/**
 * The prompt of a message: its words, or, a skill asked without any, the skill
 * named as `/name`, which the conversation shows as the message of the user.
 */
export const promptOf = (words: string, skill?: string | null) =>
  words.trim() !== "" ? words : skill ? `/${skill}` : "";
/** The words of a prompt sent with a skill: none when the prompt is the skill named alone. */
const wordsOf = (prompt: string, skill?: string) =>
  skill !== undefined && prompt === `/${skill}` ? "" : prompt;

/**
 * The last choice of a model of the user, kept by the browser for the next
 * visits: one agent serves every user of the collector.
 */
export const MODEL_KEY = "oc3.assistant.model";
function readModelChoice(): string | null {
  try {
    return localStorage.getItem(MODEL_KEY);
  } catch {
    return null;
  }
}
function keepModelChoice(id: string | null) {
  try {
    if (id === null) localStorage.removeItem(MODEL_KEY);
    else localStorage.setItem(MODEL_KEY, id);
  } catch {
    // A comfort: the choice holds for the page.
  }
}
/** The model the last turn of a page of history ran on. */
function lastModelOf(messages: readonly StoredMessage[]): string | null {
  let last: string | null = null;
  for (const message of messages)
    if (message.role === "assistant" && message.modelId !== undefined) last = message.modelId;
  return last;
}

/**
 * What one conversation holds: its thread, the operation it runs, the call it
 * waits on, its feedback, its model and its message queued. Each conversation
 * has its own: a turn streams into its own while the user reads another.
 */
interface ThreadState {
  conversation: Conversation | null;
  messages: ChatMessage[];
  resumed: boolean;
  /** The history of the conversation is read: a turn may start. */
  historyReady: boolean;
  /** The page of the history before the oldest shown, empty when there is none. */
  historyCursor: string;
  /** A snapshot left out the oldest turns, which selecting the conversation again reads. */
  partial: boolean;
  pending: Pending;
  /** The failure of the last operation, null without one. */
  error: unknown;
  notice: Notice;
  confirmation: ChatConfirmation | null;
  /** The feedback of the user per turn ID. */
  ratings: Record<string, Rating>;
  /** The model chosen in it, or of its last turn. */
  modelId: string | null;
  /** The message the user queued in it, sent once a run of it ends normally. */
  queued: Omit<Queued, "conversationId"> | null;
  /** Created by the turn that runs in it, its first. */
  fresh: boolean;
  /**
   * A turn of it ended out of sight on a failure or a stop: kept as it is until
   * shown, the agent storing no such turn.
   */
  unseen: boolean;
}

/** The view of one conversation an operation changes: its thread, and the list. */
interface ChatState extends ThreadState {
  conversations: Conversation[];
}

const emptyThread = (): ThreadState => ({
  conversation: null,
  messages: [],
  resumed: false,
  historyReady: true,
  historyCursor: "",
  partial: false,
  pending: "",
  error: null,
  notice: "",
  confirmation: null,
  ratings: {},
  modelId: null,
  queued: null,
  fresh: false,
  unseen: false,
});

const pickThread = (view: ChatState): ThreadState => ({
  conversation: view.conversation,
  messages: view.messages,
  resumed: view.resumed,
  historyReady: view.historyReady,
  historyCursor: view.historyCursor,
  partial: view.partial,
  pending: view.pending,
  error: view.error,
  notice: view.notice,
  confirmation: view.confirmation,
  ratings: view.ratings,
  modelId: view.modelId,
  queued: view.queued,
  fresh: view.fresh,
  unseen: view.unseen,
});

/** The key of the conversation not created yet: the first message sent creates it. */
const NEW = "";
/** The key of the list read, an operation of no conversation. */
const LIST = "#list";

/** The chat: the list, the conversation on display, and the conversations held. */
interface Chat {
  conversations: Conversation[];
  selected: string;
  threads: Record<string, ThreadState>;
}

/** The chat it starts as: loading, as it reads its conversations next. */
const startingChat = (): Chat => ({
  conversations: [],
  selected: NEW,
  threads: { [NEW]: emptyThread(), [LIST]: { ...emptyThread(), pending: "loading" } },
});

/** Applies a change to the view of one conversation; one gone is not made again unless `create`. */
function changeThread(
  chat: Chat,
  key: string,
  change: (view: ChatState) => ChatState,
  create = true,
): Chat {
  const thread = chat.threads[key] ?? (create ? emptyThread() : undefined);
  if (thread === undefined) return chat;
  const next = change({ ...thread, conversations: chat.conversations });
  return {
    ...chat,
    conversations: next.conversations,
    threads: { ...chat.threads, [key]: pickThread(next) },
  };
}

/** The fields of the state that belong to the conversation shown, for none. */
const noConversation = {
  conversation: null,
  messages: [],
  resumed: false,
  historyReady: true,
  historyCursor: "",
  partial: false,
  confirmation: null,
  ratings: {},
} satisfies Partial<ChatState>;

const assistantMessage = (id: string, fields: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role: "assistant",
  text: "",
  steps: [],
  stepsOmitted: 0,
  runs: [],
  liveSince: null,
  status: "running",
  usage: null,
  messageIds: [],
  textId: "",
  ...fields,
});

const userMessage = (id: string, text: string, fields: Partial<ChatMessage> = {}): ChatMessage =>
  assistantMessage(id, { role: "user", text, status: "completed", ...fields });

/** A step of an answer, running until its result. */
export const newStep = (id: string, tool: string, fields: Partial<Step> = {}): Step => ({
  id,
  tool,
  arguments: null,
  startedAt: null,
  endedAt: null,
  status: "running",
  resultExcerpt: "",
  resultTruncated: false,
  refusal: "",
  ...fields,
});

/**
 * The status a result gives its step: isError, which the agent gives with every
 * result; a result cut by the agent or by the compaction of the history
 * succeeded. Without isError, from a snapshot of results stored before it or an
 * older agent, a result of an MCP tool without structured content is a refusal,
 * the tools of the agent giving none when they succeed.
 */
function resultStatus(tool: string, result: ToolResult): Step["status"] {
  if (result.rejected) return "rejected";
  if (result.isError === true) return "failed";
  if (result.isError === false || result.omitted || result.structured) return "completed";
  return AGENT_TOOLS.has(tool) ? "completed" : "failed";
}

/**
 * One message per turn, as the stream shows it: the assistant messages of a turn
 * the history gives one by one join, their texts as paragraphs, their AG-UI IDs
 * all held, the steps, runs and tokens of the last one.
 */
function mergeTurns(messages: ChatMessage[]): ChatMessage[] {
  const merged: ChatMessage[] = [];
  for (const message of messages) {
    const last = merged.at(-1);
    if (
      message.role === "assistant" &&
      last?.role === "assistant" &&
      last.turnId !== undefined &&
      last.turnId === message.turnId
    ) {
      merged[merged.length - 1] = {
        ...message,
        text: [last.text, message.text].filter((text) => text !== "").join("\n\n"),
        messageIds: [...last.messageIds, ...message.messageIds],
        steps: message.steps.length > 0 ? message.steps : last.steps,
        stepsOmitted: message.stepsOmitted || last.stepsOmitted,
        runs: message.runs.length > 0 ? message.runs : last.runs,
        usage: message.usage ?? last.usage,
      };
      continue;
    }
    merged.push(message);
  }
  return merged;
}

/** The stored messages as the transcript shows them, the call a user edited with its edit. */
function historyMessages(messages: StoredMessage[]): ChatMessage[] {
  return mergeTurns(
    messages.map(({ id, turnId, role, text, createdAt, history, skill }) =>
      role === "assistant"
        ? assistantMessage(id, {
            turnId,
            text,
            createdAt,
            status: "completed",
            messageIds: [id],
            textId: id,
            steps: (history?.steps ?? []).map((step) => ({
              ...step,
              arguments: step.editedArgs ?? step.arguments,
            })),
            stepsOmitted: history?.stepsOmitted ?? 0,
            runs: history?.runs ?? [],
            usage: history?.usage ?? null,
          })
        : userMessage(id, text, { turnId, createdAt, ...(skill !== undefined ? { skill } : {}) }),
    ),
  );
}

/** The feedback the agent returned with the messages, per turn, keeping what the user changed since. */
function historyRatings(
  messages: StoredMessage[],
  ratings: Record<string, Rating> = {},
): Record<string, Rating> {
  const result = { ...ratings };
  for (const message of messages)
    if (message.feedback !== undefined && result[message.turnId] === undefined)
      result[message.turnId] = { feedback: message.feedback, pending: false, error: null };
  return result;
}

/** The messages this page holds, by their AG-UI IDs, for the agent to tell whether it is in phase. */
const heldMessages = (messages: ChatMessage[]): HeldMessage[] =>
  messages.flatMap((message): HeldMessage[] =>
    message.role === "user"
      ? [{ id: message.id, role: "user" }]
      : message.messageIds.map((id) => ({ id, role: "assistant" })),
  );

/** The turn a message of the agent belongs to: it goes by `<turn ID>:<sequence>`. */
const turnOf = (id: string) => /^([A-Za-z0-9_.~-]{1,128}):[1-9]\d{0,18}$/.exec(id)?.[1];

/** The message, named after an AG-UI message of its turn. */
const holding = (message: ChatMessage, id: string): ChatMessage =>
  id === "" || message.messageIds.includes(id)
    ? message
    : {
        ...message,
        messageIds: [...message.messageIds, id],
        turnId: message.turnId ?? turnOf(id),
      };

/** The call a resumed run gives the result of first: its name, and the arguments the user edited. */
interface Resumed {
  name: string;
  editedArgs?: Args;
}

type ResultEvent = Extract<RunEvent, { type: EventType.TOOL_CALL_RESULT }>;

/** Applies one event of a run to the answer it streams. */
function applyRunEvent(message: ChatMessage, event: RunEvent, resumed?: Resumed): ChatMessage {
  switch (event.type) {
    case EventType.TEXT_MESSAGE_START:
      return holding(message, event.messageId);
    case EventType.TEXT_MESSAGE_CONTENT: {
      // The answers of the model in a turn read as paragraphs of one message.
      const separate = message.text !== "" && message.textId !== event.messageId;
      return {
        ...message,
        text: message.text + (separate ? "\n\n" : "") + event.delta,
        textId: event.messageId,
      };
    }
    case EventType.RUN_STARTED:
      return {
        ...message,
        runs: [...message.runs, { startedAt: event.at, endedAt: null }],
        liveSince: Date.now(),
      };
    case EventType.TOOL_CALL_START: {
      const next = holding(message, event.parentMessageId);
      return {
        ...next,
        steps: [
          ...next.steps,
          newStep(event.toolCallId, event.toolCallName, { startedAt: event.at }),
        ],
      };
    }
    case EventType.TOOL_CALL_END:
      return {
        ...message,
        steps: message.steps.map((step) =>
          step.id === event.toolCallId ? { ...step, arguments: event.arguments } : step,
        ),
      };
    case EventType.TOOL_CALL_RESULT:
      return applyResult(message, event, resumed);
    default:
      return message;
  }
}

function applyResult(message: ChatMessage, event: ResultEvent, resumed?: Resumed): ChatMessage {
  const runStart = message.runs.at(-1)?.startedAt ?? null;
  // The stream gave the call as the model proposed it: it ran with the
  // arguments the user edited.
  const edited = resumed?.editedArgs;
  const finish = (step: Step): Step => {
    const status = resultStatus(step.tool, event);
    return {
      ...step,
      status,
      // A call the user confirmed runs in the run that resumes it.
      startedAt: step.status === "pending" ? (runStart ?? step.startedAt) : step.startedAt,
      // A call the user rejected did not run: it has no end.
      endedAt: status === "rejected" ? null : (event.at ?? step.endedAt),
      resultExcerpt: event.excerpt,
      resultTruncated: event.truncated,
      refusal: status === "failed" ? event.refusal : "",
      ...(edited !== undefined ? { arguments: edited, editedArgs: edited } : {}),
    };
  };
  if (message.steps.some((step) => step.id === event.toolCallId))
    return {
      ...message,
      steps: message.steps.map((step) => (step.id === event.toolCallId ? finish(step) : step)),
    };
  return resumed !== undefined
    ? {
        ...message,
        steps: [
          ...message.steps,
          finish(
            newStep(event.toolCallId, resumed.name, { startedAt: runStart, status: "pending" }),
          ),
        ],
      }
    : message;
}

/**
 * Ends the answer with the result of its run: a completed turn, named for its
 * feedback, or a call waiting for a decision. A turn resumed after a confirmation
 * counts the tokens of all its runs.
 */
function finishRun(message: ChatMessage, result: RunResult): ChatMessage {
  const usage =
    result.tokens === null
      ? message.usage
      : { totalTokens: (message.usage?.totalTokens ?? 0) + result.tokens };
  // The run ends on the clock of the agent; the live timer stops.
  const last = message.runs.at(-1);
  const runs =
    last === undefined
      ? message.runs
      : [
          ...message.runs.slice(0, -1),
          { startedAt: last.startedAt ?? result.startedAt, endedAt: result.endedAt },
        ];
  // The call a run ends on waits for the decision of the user.
  return result.outcome === "interrupt"
    ? {
        ...message,
        status: "awaiting_confirmation",
        usage,
        runs,
        liveSince: null,
        turnId: message.turnId ?? result.turnId,
        steps: message.steps.map((step) =>
          step.status === "running" ? { ...step, status: "pending" } : step,
        ),
      }
    : {
        ...message,
        status: "completed",
        usage,
        runs,
        liveSince: null,
        turnId: result.turnId !== "" ? result.turnId : message.turnId,
      };
}

/** The thread of a snapshot: the prompts, and one answer per turn with its texts and tool calls. */
function snapshotThread(messages: SnapshotMessage[]): ChatMessage[] {
  const thread: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      thread.push(
        userMessage(message.id, message.content, {
          ...(message.skill !== undefined ? { skill: message.skill } : {}),
        }),
      );
      continue;
    }
    if (message.role === "tool") {
      // The last answer that called it: ES2022 has no findLastIndex.
      let index = thread.length - 1;
      while (
        index >= 0 &&
        !(
          thread[index]?.role === "assistant" &&
          thread[index]?.steps.some((step) => step.id === message.toolCallId)
        )
      )
        index--;
      const item = thread[index];
      if (item !== undefined)
        thread[index] = applyResult(item, {
          ...message,
          type: EventType.TOOL_CALL_RESULT,
          at: null,
        });
      continue;
    }
    const turnId = turnOf(message.id);
    const last = thread.at(-1);
    const answer =
      last?.role === "assistant" && turnId !== undefined && last.turnId === turnId
        ? last
        : assistantMessage(message.id, { status: "completed", turnId });
    if (answer !== last) thread.push(answer);
    let next = holding(answer, message.id);
    if (message.content !== "")
      next = applyRunEvent(next, {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: message.id,
        delta: message.content,
      });
    // A call without its result is the one the turn waits on.
    next = {
      ...next,
      steps: [
        ...next.steps,
        ...message.toolCalls.map((call) =>
          newStep(call.id, call.name, { arguments: call.arguments, status: "pending" }),
        ),
      ],
    };
    thread[thread.length - 1] = next;
  }
  return thread;
}

type Snapshot = Extract<RunEvent, { type: EventType.MESSAGES_SNAPSHOT }>;

/**
 * Shows the thread a snapshot gives a page out of phase, such as after another
 * tab ran turns: it replaces the messages, the answer the run streams following
 * it, or going on with the answer so far of the turn it resumes. The ratings are
 * kept by turn.
 */
function applySnapshot(
  previous: ChatState,
  snapshot: Snapshot,
  answerId: string,
  promptSkill?: string,
): ChatState {
  // The skill of a prompt the snapshot does not name: the one the page holds
  // under the same ID, as the history gave it, and, for the prompt of the
  // run, which goes under another ID out of phase, the one it was sent with.
  const held = new Map(
    previous.messages.flatMap((message) =>
      message.role === "user" && message.skill !== undefined ? [[message.id, message.skill]] : [],
    ),
  );
  const prompts = snapshotThread(snapshot.messages);
  // ES2022 has no findLastIndex.
  let lastPrompt = prompts.length - 1;
  while (lastPrompt >= 0 && prompts[lastPrompt]?.role !== "user") lastPrompt -= 1;
  const thread = prompts.map((message, index) => {
    if (message.role !== "user" || message.skill !== undefined) return message;
    const skill = held.get(message.id) ?? (index === lastPrompt ? promptSkill : undefined);
    return skill !== undefined ? { ...message, skill } : message;
  });
  const running = previous.messages.find((message) => message.id === answerId);
  const last = thread.at(-1);
  const messages =
    running?.turnId !== undefined && last?.role === "assistant" && last.turnId === running.turnId
      ? [
          ...thread.slice(0, -1),
          { ...last, id: running.id, status: running.status, usage: running.usage },
        ]
      : [...thread, ...(running !== undefined ? [running] : [])];
  return {
    ...previous,
    messages,
    historyCursor: "",
    partial: snapshot.omittedTurns > 0,
    notice: snapshot.omittedTurns > 0 ? "partial" : previous.notice,
  };
}

interface Operation {
  controller: AbortController;
  epoch: number;
  /** The conversation it is of, the one a first turn created once it is. */
  key: string;
  /** The key it started under: a view not rendered again since still finds it by it. */
  origin: string;
  kind: Pending;
}

type Update = (change: (previous: ChatState) => ChatState) => void;
type Commit = (change: (previous: Chat) => Chat) => void;

interface OperationContext {
  signal: AbortSignal;
  /** Changes the view of the conversation of the operation. */
  update: Update;
  /** Changes the whole chat. */
  commit: Commit;
  /** Goes on under the conversation a first turn created. */
  rekey: (to: string) => void;
}

/**
 * The conversations of the user with the assistant, the one shown, and the turns
 * running. Only the list, the capabilities of the agent, which tell whether the
 * answers take a feedback and the runs choose their model, and the models it
 * offers then, are read by themselves: a conversation starts, and a turn runs,
 * on an action of the user only. Each conversation holds its own thread and runs
 * one operation at a time: a turn goes on in one while the user reads, or runs a
 * turn in, another. Leaving the page stops them, and what they give late is
 * dropped.
 *
 * A message the user sends while a turn runs in its conversation, or while a
 * call waits there for a decision, is queued there: one at most, in memory only,
 * sent once a run of its conversation ends normally, never after a stop, a
 * failure, or on a confirmation.
 *
 * A prompt goes with the context of the interface `interfaceContext` reads (the
 * page under the dock), when it is sent, or when it was queued.
 */
export function useAssistantChat(
  client: AssistantClient,
  enabled = true,
  identity = "",
  interfaceContext: () => readonly InterfaceEntry[] = () => [],
) {
  // The chat starts as loading, as it reads its conversations once mounted and
  // enabled: nothing shows it ready, empty, before they are read.
  const [state, setState] = useState(startingChat);
  // The conversations whose run just ended normally, which release their queue.
  const [releases, setReleases] = useState<string[]>([]);
  const releaseIn = (id: string) => {
    setReleases((previous) => (previous.includes(id) ? previous : [...previous, id]));
  };
  const epoch = useRef(0);
  // The operations running, by the key of their conversation: one each.
  const active = useRef(new Map<string, Operation>());
  const nextId = useRef(0);
  // The turns that ended, counted, and whether one failed since no turn ran.
  const [ended, setEnded] = useState({ count: 0, failed: false });
  const failedSinceRest = useRef(false);
  // Feedback requests run beside the turns, and stop with the page.
  const feedbackRequests = useRef(new Set<AbortController>());
  // Whether the agent takes the feedback of the client and the identity: true
  // or false as it says, null when it could not be read. The feedback is off
  // until the agent says it is on, so that an operator who turned it off never
  // has it offered; a read that failed is tried again with the next action of
  // the user (retryCapabilities).
  // Whether its runs choose their model is read with it: models, true or
  // false, null as feedback when it could not be read. Whether a run may ask
  // a skill, skills, too.
  const [capabilities, setCapabilities] = useState<{
    client: AssistantClient | null;
    identity: string;
    feedback: boolean | null;
    models: boolean | null;
    skills: boolean | null;
  }>({ client: null, identity: "", feedback: null, models: null, skills: null });
  const [capabilitiesRetry, setCapabilitiesRetry] = useState(0);
  // A read under way, which an action of the user does not start again.
  const capabilitiesReading = useRef(false);
  const capabilitiesOwn = capabilities.client === client && capabilities.identity === identity;
  const capabilitiesKnown = capabilitiesOwn && capabilities.feedback !== null;
  useEffect(() => {
    if (!enabled || capabilitiesKnown) return;
    const controller = new AbortController();
    capabilitiesReading.current = true;
    const settle = (result: Capabilities | null) => {
      if (controller.signal.aborted) return;
      capabilitiesReading.current = false;
      setCapabilities({
        client,
        identity,
        feedback: result === null ? null : result.feedback,
        models: result === null ? null : result.models,
        skills: result === null ? null : result.skills,
      });
    };
    Promise.resolve()
      .then(() => client.getCapabilities({ signal: controller.signal }))
      .then(settle, () => {
        settle(null);
      });
    return () => {
      controller.abort();
      capabilitiesReading.current = false;
    };
  }, [client, enabled, identity, capabilitiesKnown, capabilitiesRetry]);
  const feedbackEnabled = enabled && capabilitiesOwn && capabilities.feedback === true;

  // The models the agent offers, read once it says its runs choose them: the
  // list, or null when it could not be read, tried again with the next action
  // of the user. No choice is offered without a list of two models or more:
  // the runs then send none, and run on the default model.
  const [models, setModels] = useState<{
    client: AssistantClient | null;
    identity: string;
    list: Model[] | null;
  }>({ client: null, identity: "", list: null });
  const [modelsRetry, setModelsRetry] = useState(0);
  const modelsReading = useRef(false);
  const modelsOwn = models.client === client && models.identity === identity;
  const modelsOffered = enabled && capabilitiesOwn && capabilities.models === true;
  const modelsKnown = modelsOwn && models.list !== null;
  useEffect(() => {
    if (!modelsOffered || modelsKnown) return;
    const controller = new AbortController();
    modelsReading.current = true;
    const settle = (list: Model[] | null) => {
      if (controller.signal.aborted) return;
      modelsReading.current = false;
      setModels({ client, identity, list });
    };
    // A collector that relays no list offers no choice, and is not asked
    // again: the runs go on the default model.
    Promise.resolve()
      .then(() => client.listModels({ signal: controller.signal }))
      .then(settle, (error: unknown) => {
        settle(error instanceof AssistantError && error.code === "models_unlisted" ? [] : null);
      });
    return () => {
      controller.abort();
      modelsReading.current = false;
    };
  }, [client, identity, modelsOffered, modelsKnown, modelsRetry]);
  // Read again, as for a model the agent no longer offers: no choice is
  // offered until the new list comes, a message sent meanwhile going on the
  // default model.
  const readModelsAgain = () => {
    setModels((previous) =>
      previous.client === client && previous.identity === identity
        ? { ...previous, list: null }
        : previous,
    );
    setModelsRetry((count) => count + 1);
  };
  const modelList =
    modelsOffered && modelsOwn && models.list !== null && models.list.length >= 2
      ? models.list
      : null;

  // The skills a run may ask, read once the agent says its runs take one: the
  // list, or null when it could not be read, tried again with the next action
  // of the user. None to ask, no list is offered.
  const [skills, setSkills] = useState<{
    client: AssistantClient | null;
    identity: string;
    list: Skill[] | null;
  }>({ client: null, identity: "", list: null });
  const [skillsRetry, setSkillsRetry] = useState(0);
  const skillsReading = useRef(false);
  const skillsOwn = skills.client === client && skills.identity === identity;
  const skillsOffered = enabled && capabilitiesOwn && capabilities.skills === true;
  const skillsKnown = skillsOwn && skills.list !== null;
  useEffect(() => {
    if (!skillsOffered || skillsKnown) return;
    const controller = new AbortController();
    skillsReading.current = true;
    const settle = (list: Skill[] | null) => {
      if (controller.signal.aborted) return;
      skillsReading.current = false;
      setSkills({ client, identity, list });
    };
    // A collector that relays no list offers none, and is not asked again.
    Promise.resolve()
      .then(() => client.listSkills({ signal: controller.signal }))
      .then(settle, (error: unknown) => {
        settle(error instanceof AssistantError && error.code === "skills_unlisted" ? [] : null);
      });
    return () => {
      controller.abort();
      skillsReading.current = false;
    };
  }, [client, identity, skillsOffered, skillsKnown, skillsRetry]);
  // Read again, as for a skill the agent no longer serves to the user.
  const readSkillsAgain = () => {
    setSkills((previous) =>
      previous.client === client && previous.identity === identity
        ? { ...previous, list: null }
        : previous,
    );
    setSkillsRetry((count) => count + 1);
  };
  const skillList =
    skillsOffered && skillsOwn && skills.list !== null && skills.list.length > 0
      ? skills.list
      : null;
  // The model of a conversation, by its ID: the one chosen in it or of its last
  // turn, else the last choice of the user the browser keeps, read once, else
  // the default. An ID the list no longer holds, or that the user cannot run on,
  // is passed over. A new conversation, or one that names no model, starts from
  // the choice kept. Each conversation holds its own: one read out of sight does
  // not change the one on display.
  const [kept, setKept] = useState(readModelChoice);
  const offered = (id: string | null | undefined): id is string =>
    typeof id === "string" &&
    modelList !== null &&
    modelList.some((item) => item.id === id && item.ready);
  const modelOf = (thread: ThreadState | undefined): string | null => {
    if (modelList === null) return null;
    if (offered(thread?.modelId)) return thread.modelId;
    if (offered(kept)) return kept;
    return (
      modelList.find((item) => item.default && item.ready)?.id ??
      modelList.find((item) => item.ready)?.id ??
      null
    );
  };

  // An action of the user reads again what could not be read.
  const retryCapabilities = () => {
    if (capabilitiesOwn && capabilities.feedback === null && !capabilitiesReading.current)
      setCapabilitiesRetry((count) => count + 1);
    if (modelsOffered && modelsOwn && models.list === null && !modelsReading.current)
      setModelsRetry((count) => count + 1);
    if (skillsOffered && skillsOwn && skills.list === null && !skillsReading.current)
      setSkillsRetry((count) => count + 1);
  };

  const perform = useCallback(
    async <T>(
      key: string,
      kind: Pending,
      action: (context: OperationContext) => Promise<T>,
    ): Promise<T | undefined> => {
      if (active.current.has(key)) return undefined;
      const operation: Operation = {
        controller: new AbortController(),
        epoch: epoch.current,
        key,
        origin: key,
        kind,
      };
      active.current.set(key, operation);
      const current = () =>
        operation.epoch === epoch.current && active.current.get(operation.key) === operation;
      const live = () => current() && !operation.controller.signal.aborted;
      const commit: Commit = (change) => {
        if (live()) setState(change);
      };
      // The key read now: the change goes to the conversation the operation is
      // of when it is asked, React applying it later.
      const update: Update = (change) => {
        const at = operation.key;
        commit((previous) => changeThread(previous, at, change));
      };
      const rekey = (to: string) => {
        if (!live() || to === operation.key || active.current.has(to)) return;
        const from = operation.key;
        active.current.delete(from);
        active.current.set(to, operation);
        operation.key = to;
        setState((previous) => {
          const threads = { ...previous.threads, [to]: previous.threads[from] ?? emptyThread() };
          delete threads[from];
          if (from === NEW) threads[NEW] = emptyThread();
          return {
            ...previous,
            threads,
            selected: previous.selected === from ? to : previous.selected,
          };
        });
      };
      // An operation clears what the last ones told: the error of the list too,
      // told in every conversation.
      setState((previous) => {
        let next = changeThread(previous, key, (view) => ({
          ...view,
          pending: kind,
          error: null,
          notice: "",
        }));
        const list = next.threads[LIST];
        if (key !== LIST && list !== undefined && list.error !== null)
          next = { ...next, threads: { ...next.threads, [LIST]: { ...list, error: null } } };
        return next;
      });
      let failed = false;
      try {
        const result = await action({ signal: operation.controller.signal, update, commit, rekey });
        return live() ? result : undefined;
      } catch (error) {
        if (current()) {
          const stopped =
            operation.controller.signal.aborted ||
            (error instanceof DOMException && error.name === "AbortError");
          // A refusal of the turns of the user at their limit is no failure: the
          // message is queued again, or the action still waits.
          failed =
            !stopped &&
            !(error instanceof AssistantError && error.code === "too_many_user_requests");
          const at = operation.key;
          const turn = kind === "turn" || kind === "confirming";
          setState((previous) =>
            changeThread(
              previous,
              at,
              (view) => ({
                ...view,
                // Kept until shown, ended out of sight.
                unseen: view.unseen || (turn && previous.selected !== at),
                error: stopped ? null : error,
                notice: stopped ? "stopped" : "",
                messages: view.messages.map((message) =>
                  message.status !== "running"
                    ? message
                    : {
                        ...message,
                        status: stopped ? "stopped" : "failed",
                        liveSince: null,
                        steps: message.steps.map((step) =>
                          step.status === "running" || step.status === "pending"
                            ? { ...step, status: "interrupted" }
                            : step,
                        ),
                      },
                ),
              }),
              false,
            ),
          );
        }
        return undefined;
      } finally {
        if (current()) {
          const at = operation.key;
          active.current.delete(at);
          setState((previous) =>
            changeThread(previous, at, (view) => ({ ...view, pending: "" }), false),
          );
          if (kind === "turn" || kind === "confirming") {
            // A failure is told once no turn runs, whatever ends after it.
            if (failed) failedSinceRest.current = true;
            const failedSince = failedSinceRest.current;
            setEnded((previous) => ({ count: previous.count + 1, failed: failedSince }));
            const answering = [...active.current.values()].some(
              (running) => running.kind === "turn" || running.kind === "confirming",
            );
            if (!answering) failedSinceRest.current = false;
          }
        }
      }
    },
    [],
  );

  // Shows the conversation `key`: the ones left are dropped, but those running
  // an operation, waiting on a call, holding a message queued or a turn that
  // ended out of sight, and the one not created yet. The one shown is seen.
  const prune = (chat: Chat, key: string): Chat => {
    const threads: Record<string, ThreadState> = {};
    for (const [held, thread] of Object.entries(chat.threads))
      if (
        held === key ||
        held === NEW ||
        held === LIST ||
        active.current.has(held) ||
        thread.confirmation !== null ||
        thread.queued !== null ||
        thread.unseen
      )
        threads[held] =
          held === key && (thread.unseen || thread.fresh)
            ? { ...thread, unseen: false, fresh: false }
            : thread;
    return { ...chat, selected: key, threads };
  };
  // A conversation being read and left is read no more.
  const select = (key: string) => {
    const leaving = state.selected;
    const reading = leaving !== key ? active.current.get(leaving) : undefined;
    if (reading?.kind === "resuming") reading.controller.abort();
    setState((previous) => prune(previous, key));
  };
  // The conversation on display, as the chat holds it.
  const shown = state.threads[state.selected] ?? emptyThread();
  const model = modelOf(shown);
  // Chosen, the model goes with the conversation on display, and is kept for
  // the next ones.
  const selectModel = (id: string) => {
    if (!offered(id)) return;
    keepModelChoice(id);
    setKept(id);
    setState((previous) =>
      changeThread(previous, previous.selected, (view) => ({ ...view, modelId: id })),
    );
  };

  const refreshConversations = useCallback(
    () =>
      perform(LIST, "loading", async ({ signal, commit }) => {
        const conversations = await client.listConversations({ signal });
        commit((previous) => ({
          ...previous,
          conversations,
          threads: Object.fromEntries(
            Object.entries(previous.threads).map(([key, thread]) => [
              key,
              thread.conversation === null
                ? thread
                : {
                    ...thread,
                    conversation:
                      conversations.find((item) => item.id === thread.conversation?.id) ??
                      thread.conversation,
                  },
            ]),
          ),
        }));
      }),
    [client, perform],
  );

  // Mounted, the list is read; left, the operations and the feedback requests
  // stop, and what they give late is dropped, the epoch having moved on. Not
  // enabled, nothing is read: the chat the application holds for all its pages
  // waits for the assistant to be opened once. Another identity, by a sign-in or
  // an impersonation, stops the former one's operations the same way, and starts
  // the chat afresh, its conversations, its queues and its pending actions
  // dropped.
  const shownIdentity = useRef(identity);
  useEffect(() => {
    if (shownIdentity.current !== identity) {
      shownIdentity.current = identity;
      setState(startingChat());
      setReleases([]);
      failedSinceRest.current = false;
    }
    if (!enabled) return;
    const counter = epoch;
    const operations = active.current;
    counter.current++;
    void refreshConversations();
    const requests = feedbackRequests.current;
    return () => {
      counter.current++;
      for (const operation of operations.values()) operation.controller.abort();
      operations.clear();
      for (const controller of requests) controller.abort();
      requests.clear();
    };
  }, [refreshConversations, enabled, identity]);

  /**
   * Shows no conversation: the next prompt starts one, so that no conversation
   * is kept without a turn. Nothing goes to the agent until then. A turn running
   * in the conversation left goes on, out of sight.
   */
  // The conversation not created yet shows as it is while its turn runs, or
  // from another if its turn ended out of sight; else it starts again empty,
  // also on display, such as after a first message whose conversation could
  // not be created.
  const startConversation = () => {
    if (active.current.has(NEW)) {
      if (state.selected !== NEW) select(NEW);
      return;
    }
    setState((previous) =>
      prune(
        previous.threads[NEW]?.unseen === true
          ? previous
          : { ...previous, threads: { ...previous.threads, [NEW]: emptyThread() } },
        NEW,
      ),
    );
  };

  const resumeConversation = (id: string) => {
    retryCapabilities();
    const held = state.threads[id];
    const onDisplay = state.selected === id;
    if (onDisplay && held?.conversation?.id === id && !held.partial) return undefined;
    // A conversation whose turn runs, or whose turn ended out of sight, shows as
    // the chat holds it: read again, it would lose what its run streams, or the
    // turn the agent did not store. One whose call waits is read again: the
    // decision may have been taken elsewhere.
    if (!onDisplay && held !== undefined && (active.current.has(id) || held.unseen)) {
      select(id);
      return undefined;
    }
    if (active.current.has(id)) return undefined;
    // One whose call waits shows as the chat holds it, its question and the
    // answer of its turn with it, which the history does not hold: only whether
    // the same call still waits is read, the whole history when it changed.
    const waiting = !onDisplay && held?.conversation?.id === id ? held.confirmation : null;
    if (waiting !== null) {
      select(id);
      return perform(id, "resuming", async ({ signal, update }) => {
        const { conversation, confirmation } = await client.getConversation(id, { signal });
        if (signal.aborted) return undefined;
        if (confirmation?.id === waiting.id) {
          update((previous) => ({ ...previous, conversation }));
          return conversation;
        }
        const page = await client.getMessages(id, { signal });
        if (signal.aborted) return undefined;
        update((previous) => ({
          ...previous,
          conversation,
          messages: historyMessages(page.messages),
          ratings: historyRatings(page.messages),
          resumed: true,
          historyReady: true,
          historyCursor: page.nextCursor,
          partial: false,
          confirmation:
            confirmation !== null
              ? { ...confirmation, conversationId: conversation.id, assistantId: null }
              : null,
        }));
        return conversation;
      });
    }
    // The conversation shown, read again whole, keeps the model chosen since.
    const reread = onDisplay && held?.conversation?.id === id;
    select(id);
    return perform(id, "resuming", async ({ signal, update }) => {
      // The call waiting, if any, stays until the read answers.
      update((previous) => ({
        ...previous,
        ...noConversation,
        confirmation: previous.confirmation,
        historyReady: false,
      }));
      const { conversation, confirmation } = await client.getConversation(id, { signal });
      if (signal.aborted) return undefined;
      const page = await client.getMessages(id, { signal });
      if (signal.aborted) return undefined;
      // Another conversation goes on with the model of its last turn.
      update((previous) => ({
        ...previous,
        conversation,
        fresh: false,
        modelId: reread ? previous.modelId : lastModelOf(page.messages),
        messages: historyMessages(page.messages),
        ratings: historyRatings(page.messages),
        resumed: true,
        historyReady: true,
        historyCursor: page.nextCursor,
        // A confirmation left waiting is shown again after a reload.
        confirmation:
          confirmation !== null
            ? { ...confirmation, conversationId: conversation.id, assistantId: null }
            : null,
      }));
      return conversation;
    });
  };

  const loadOlderMessages = () => {
    const conversation = shown.conversation;
    if (conversation === null || !shown.historyReady || shown.historyCursor === "")
      return undefined;
    const before = shown.historyCursor;
    return perform(conversation.id, "history", async ({ signal, update }) => {
      const page = await client.getMessages(conversation.id, { before, signal });
      update((previous) => {
        // Every AG-UI ID held: an answer merged goes by its last one.
        const ids = new Set(heldMessages(previous.messages).map((message) => message.id));
        return {
          ...previous,
          // A turn the pages cut in two joins again.
          messages: mergeTurns([
            ...historyMessages(page.messages.filter((message) => !ids.has(message.id))),
            ...previous.messages,
          ]),
          historyCursor: page.nextCursor,
          ratings: historyRatings(page.messages, previous.ratings),
        };
      });
      return true;
    });
  };

  const renameConversation = (title: string) => {
    const conversationShown = shown.conversation;
    if (conversationShown === null) return undefined;
    return perform(conversationShown.id, "renaming", async ({ signal, update }) => {
      const conversation = await client.renameConversation(conversationShown.id, title, { signal });
      update((previous) => ({
        ...previous,
        conversation:
          previous.conversation?.id === conversation.id ? conversation : previous.conversation,
        conversations: previous.conversations.map((item) =>
          item.id === conversation.id ? conversation : item,
        ),
      }));
      return conversation;
    });
  };

  /**
   * Deletes a conversation, the one shown by default; another leaves the one
   * shown as it is. One whose turn runs is not deleted under it.
   */
  const deleteConversation = (id = shown.conversation?.id) => {
    if (id === undefined || active.current.has(id)) return undefined;
    return perform(id, "deleting", async ({ signal, commit }) => {
      await client.deleteConversation(id, { signal });
      // A message queued in it goes with it, and its model.
      commit((previous) => {
        const threads = { ...previous.threads };
        delete threads[id];
        const next = {
          ...previous,
          threads,
          conversations: previous.conversations.filter((item) => item.id !== id),
        };
        if (previous.selected !== id) return next;
        return {
          ...next,
          selected: NEW,
          threads:
            active.current.has(NEW) || threads[NEW]?.unseen === true
              ? threads
              : { ...threads, [NEW]: emptyThread() },
        };
      });
      return true;
    });
  };

  /** Gives, replaces (feedback) or withdraws (null) the feedback of the user on a turn of the conversation shown. */
  const rateTurn = async (turnId: string, feedback: FeedbackInput | null): Promise<boolean> => {
    const conversationId = shown.conversation?.id;
    if (!feedbackEnabled || conversationId === undefined || shown.ratings[turnId]?.pending === true)
      return false;
    const requestEpoch = epoch.current;
    const controller = new AbortController();
    feedbackRequests.current.add(controller);
    // The conversation rated, whichever is on display meanwhile.
    const setRating = (change: (rating: Rating | undefined) => Rating) => {
      setState((previous) =>
        epoch.current === requestEpoch
          ? changeThread(
              previous,
              conversationId,
              (view) => ({
                ...view,
                ratings: { ...view.ratings, [turnId]: change(view.ratings[turnId]) },
              }),
              false,
            )
          : previous,
      );
    };
    setRating((rating) => ({ feedback: rating?.feedback ?? null, pending: true, error: null }));
    try {
      const stored =
        feedback === null
          ? (await client.deleteFeedback(conversationId, turnId, { signal: controller.signal }),
            null)
          : await client.setFeedback(conversationId, turnId, feedback, {
              signal: controller.signal,
            });
      setRating(() => ({ feedback: stored, pending: false, error: null }));
      return true;
    } catch (error) {
      if (
        !controller.signal.aborted &&
        !(error instanceof DOMException && error.name === "AbortError")
      ) {
        setRating((rating) => ({ feedback: rating?.feedback ?? null, pending: false, error }));
        // The operator turned the feedback off since it was read: the other
        // answers are no longer offered it.
        if (error instanceof AssistantError && error.code === "feedback_disabled")
          setCapabilities((previous) =>
            previous.client === client && previous.identity === identity
              ? { ...previous, feedback: false }
              : previous,
          );
      }
      return false;
    } finally {
      feedbackRequests.current.delete(controller);
    }
  };

  /**
   * Streams the events of a run into the answer it belongs to; a snapshot
   * replaces the thread first. `resumed` applies to the first result of a
   * resumed run, the one of the confirmed call.
   */
  // `promptSkill`, the skill the prompt of a new turn asked, which a snapshot
  // keeps on it.
  const runEvents = (answerId: string, update: Update, resumed?: Resumed, promptSkill?: string) => {
    let pending = resumed;
    return (event: RunEvent) => {
      const call = event.type === EventType.TOOL_CALL_RESULT ? pending : undefined;
      if (call !== undefined) pending = undefined;
      update((previous) =>
        event.type === EventType.MESSAGES_SNAPSHOT
          ? applySnapshot(previous, event, answerId, promptSkill)
          : {
              ...previous,
              messages: previous.messages.map((message) =>
                message.id === answerId ? applyRunEvent(message, event, call) : message,
              ),
            },
      );
    };
  };

  /** Ends the answer with the result of its run, and shows the call it waits on. */
  const finish = (result: RunResult, conversationId: string, answerId: string, update: Update) => {
    update((previous) => ({
      ...previous,
      messages: previous.messages.map((message) =>
        message.id === answerId ? finishRun(message, result) : message,
      ),
      confirmation:
        result.outcome === "interrupt"
          ? { ...result.confirmation, conversationId, assistantId: answerId }
          : previous.confirmation,
    }));
  };

  /**
   * Answers the call the conversation shown waits on with a run that resumes it,
   * streamed into the answer of its turn, or a new one after a reload.
   * `editedArgs`, with an approval of an editable call, are the arguments the
   * user edited, a full replacement of those of the call.
   */
  const decide = (approved: boolean, editedArgs?: Args) => {
    const confirmation = shown.confirmation;
    if (
      confirmation === null ||
      (editedArgs !== undefined && (!approved || !confirmation.editable))
    )
      return undefined;
    const held = heldMessages(shown.messages);
    let endedIn: string | null = null;
    const existing = confirmation.assistantId;
    const exists = existing !== null && shown.messages.some((message) => message.id === existing);
    return perform(confirmation.conversationId, "confirming", async ({ signal, update }) => {
      const answerId = exists && existing !== null ? existing : `local:${String(++nextId.current)}`;
      update((previous) => ({
        ...previous,
        confirmation: null,
        messages: exists
          ? previous.messages.map((message) =>
              message.id === answerId ? { ...message, status: "running" } : message,
            )
          : [...previous.messages, assistantMessage(answerId, { turnId: confirmation.turnId })],
      }));
      let result: RunResult;
      // Whether the run streamed: refused before, the decision was not taken.
      let streamed = false;
      const onEvent = runEvents(answerId, update, {
        name: confirmation.tool.name,
        ...(editedArgs !== undefined ? { editedArgs } : {}),
      });
      try {
        result = await client.run(
          confirmation.conversationId,
          {
            held,
            resume: {
              interruptId: confirmation.id,
              approved,
              ...(editedArgs !== undefined ? { editedArgs } : {}),
            },
          },
          {
            signal,
            onEvent: (event) => {
              streamed = true;
              onEvent(event);
            },
          },
        );
      } catch (error) {
        // The agent refused the edit, or refused the run for a while before it
        // began, such as with the turns of the user at their limit, or could not
        // be reached, by this page or by the relay: the action still waits, for
        // the user to correct the form or decide again.
        const passing =
          error instanceof AssistantError &&
          (error.status === 429 ||
            error.status === 503 ||
            error.code === "network_error" ||
            error.code === "assistant_unreachable");
        const editRefused =
          error instanceof Error && "code" in error && error.code === "invalid_edited_arguments";
        if (editRefused || (!streamed && !signal.aborted && passing))
          update((previous) => ({
            ...previous,
            confirmation,
            messages: exists
              ? previous.messages.map((message) =>
                  message.id === answerId
                    ? { ...message, status: "awaiting_confirmation" }
                    : message,
                )
              : previous.messages.filter((message) => message.id !== answerId),
          }));
        throw error;
      }
      finish(result, confirmation.conversationId, answerId, update);
      if (result.outcome === "success") endedIn = confirmation.conversationId;
      return true;
    }).then((outcome) => {
      if (outcome === true && endedIn !== null) releaseIn(endedIn);
      return outcome;
    });
  };

  // Sends in the conversation `key`, the one on display by default, such as its
  // queued message once its run ended, whichever is on display then.
  // `queuedContext`, the context of a message queued: its page, the clock of
  // now. `runModel`, the model of a message queued; else the one chosen there.
  // `skill`, the name of a skill of the list, the agent loads first.
  const sendTo = (
    key: string,
    prompt: string,
    queuedContext?: readonly InterfaceEntry[],
    runModel?: string | null,
    skill?: string,
  ) => {
    const thread = state.threads[key];
    if (
      thread === undefined ||
      !thread.historyReady ||
      thread.confirmation !== null ||
      prompt.trim() === ""
    )
      return undefined;
    retryCapabilities();
    const turnModel = runModel === undefined ? modelOf(thread) : runModel;
    const context =
      queuedContext === undefined
        ? interfaceContext()
        : withClockOf(queuedContext, interfaceContext());
    const current = thread.conversation;
    const held = current !== null ? heldMessages(thread.messages) : [];
    let endedIn: string | null = null;
    return perform(
      current !== null ? current.id : NEW,
      "turn",
      async ({ signal, update, rekey }) => {
        // The prompt goes by the ID this page gives it, which the agent keeps.
        const promptId = client.newId();
        const answerId = `local:${String(++nextId.current)}`;
        // The prompt stays in sight, even when creating the conversation fails.
        update((previous) => ({
          ...previous,
          messages: [
            ...previous.messages,
            userMessage(promptId, prompt, {
              createdAt: new Date().toISOString(),
              ...(skill !== undefined ? { skill } : {}),
            }),
            assistantMessage(answerId),
          ],
        }));
        let conversation = current;
        if (conversation === null) {
          const created = await client.createConversation({ signal });
          conversation = created;
          update((previous) => ({
            ...previous,
            conversation: created,
            conversations: [created, ...previous.conversations],
            resumed: false,
            fresh: true,
          }));
          // The turn goes on under its conversation, the one not created yet free
          // for another.
          rekey(created.id);
        }
        if (signal.aborted) return undefined;
        let result: RunResult;
        try {
          result = await client.run(
            conversation.id,
            {
              prompt,
              promptId,
              held,
              context,
              ...(turnModel !== null ? { model: turnModel } : {}),
              ...(skill !== undefined ? { skill } : {}),
            },
            { signal, onEvent: runEvents(answerId, update, undefined, skill) },
          );
        } catch (error) {
          // An operation stopped, as by another identity, changes nothing more.
          if (signal.aborted) throw error;
          // The agent no longer offers the model: refused before the run, the
          // choice kept is forgotten if it was that model, the default model is
          // chosen in the conversation if that model was the one chosen there, as
          // a message queued with another model leaves the choice of the user as
          // it is, and the list is read again. The prompt goes to the queue of its
          // conversation, without its model, with the page it was asked from, for
          // the user to send it again; a message queued meanwhile is not replaced:
          // the prompt then stays in the thread, failed.
          // The skill is no longer served to the user, or was refused: the list
          // is read again, its step told failed, an agent of before telling no
          // error of its own tools; the prompt stays failed in the thread, and
          // its words go to the queue of its conversation, without the skill, for
          // the user to send them again.
          if (
            error instanceof AssistantError &&
            (error.code === "skill_unavailable" || error.code === "invalid_skill")
          ) {
            readSkillsAgain();
            const words = wordsOf(prompt, skill);
            update((previous) => ({
              ...previous,
              messages: previous.messages.map((message) =>
                message.id !== answerId
                  ? message
                  : {
                      ...message,
                      steps: message.steps.map((step) =>
                        step.tool === "load_skill" && step.status === "completed"
                          ? { ...step, status: "failed" as const }
                          : step,
                      ),
                    },
              ),
              ...(words.trim() !== "" && previous.queued === null
                ? {
                    queued: {
                      text: words,
                      context,
                      ...(turnModel !== null ? { model: turnModel } : {}),
                    },
                  }
                : {}),
            }));
          }
          // The turns of the user run as many as the agent allows: the prompt goes
          // back to the queue of its conversation, to be sent again, unless a
          // message is queued there already.
          if (error instanceof AssistantError && error.code === "too_many_user_requests")
            update((previous) =>
              previous.queued !== null
                ? previous
                : {
                    ...previous,
                    queued: {
                      text: wordsOf(prompt, skill),
                      context,
                      ...(turnModel !== null ? { model: turnModel } : {}),
                      ...(skill !== undefined ? { skill } : {}),
                    },
                    messages: previous.messages.filter(
                      (message) => message.id !== promptId && message.id !== answerId,
                    ),
                  },
            );
          if (error instanceof AssistantError && error.code === "model_unknown") {
            if (turnModel !== null && kept === turnModel) {
              keepModelChoice(null);
              setKept(null);
            }
            const fallback = modelList?.find((item) => item.default)?.id ?? null;
            readModelsAgain();
            update((previous) => ({
              ...previous,
              ...(turnModel === modelOf(previous) ? { modelId: fallback } : {}),
              ...(previous.queued !== null
                ? {}
                : {
                    queued: {
                      text: wordsOf(prompt, skill),
                      context,
                      ...(skill !== undefined ? { skill } : {}),
                    },
                    messages: previous.messages.filter(
                      (message) => message.id !== promptId && message.id !== answerId,
                    ),
                  }),
            }));
          }
          throw error;
        }
        finish(result, conversation.id, answerId, update);
        if (result.outcome === "interrupt") return true;
        endedIn = conversation.id;
        // The agent titles a conversation after its first completed turn: read it
        // back, so that the list does not keep an untitled entry.
        if (conversation.title === "" && !signal.aborted) {
          try {
            const titled = (await client.getConversation(conversation.id, { signal })).conversation;
            update((previous) => ({
              ...previous,
              conversation:
                previous.conversation?.id === titled.id ? titled : previous.conversation,
              conversations: previous.conversations.map((item) =>
                item.id === titled.id ? titled : item,
              ),
            }));
          } catch {
            // The title is cosmetic: the turn itself succeeded.
          }
        }
        return true;
      },
    ).then((outcome) => {
      if (outcome === true && endedIn !== null) releaseIn(endedIn);
      return outcome;
    });
  };
  const send = (
    prompt: string,
    queuedContext?: readonly InterfaceEntry[],
    runModel?: string | null,
    skill?: string,
  ) => sendTo(state.selected, prompt, queuedContext, runModel, skill);

  /**
   * Queues a message in the conversation shown, its text the user's words as
   * typed, none for a skill asked alone, the skill kept apart; false for one
   * empty or too long.
   */
  const queue = (text: string, skill?: string) => {
    if (
      promptOf(text, skill).trim() === "" ||
      new TextEncoder().encode(text).length > MAX_PROMPT_BYTES
    )
      return false;
    // The page it is asked from, the model chosen and the skill asked go with
    // it, whatever page is shown, and model chosen, once it goes.
    const item = {
      text,
      context: interfaceContext(),
      ...(model !== null ? { model } : {}),
      ...(skill !== undefined ? { skill } : {}),
    };
    setState((previous) =>
      changeThread(previous, previous.selected, (view) => ({ ...view, queued: item })),
    );
    return true;
  };
  const unqueue = () => {
    setState((previous) =>
      changeThread(previous, previous.selected, (view) => ({ ...view, queued: null }), false),
    );
  };
  /**
   * Takes the queued text back, such as into the message box: it leaves the queue,
   * and its context with it. Sent from the box, it goes with the page shown then.
   */
  const takeQueued = () => {
    const text = shown.queued?.text ?? null;
    unqueue();
    return text;
  };

  // Once the run that released it is over and rendered, the queued message of
  // its conversation goes, from a state up to date, if nothing else waits there,
  // whichever conversation is on display. Should another operation of it start
  // before this effect runs, the release waits for it.
  useEffect(() => {
    if (releases.length === 0) return;
    const id = releases.find(
      (held) => !active.current.has(held) && (state.threads[held]?.pending ?? "") === "",
    );
    if (id === undefined) return;
    setReleases((previous) => previous.filter((held) => held !== id));
    const thread = state.threads[id];
    const item = thread?.queued ?? null;
    if (thread === undefined || item === null || thread.confirmation !== null) return;
    const sent = sendTo(id, promptOf(item.text, item.skill), item.context, item.model, item.skill);
    // The message leaves the queue once it goes: refused by its thread, it waits.
    if (sent !== undefined)
      setState((previous) =>
        changeThread(previous, id, (view) => ({ ...view, queued: null }), false),
      );
    // The releases and the threads only: sendTo reads the state of this render,
    // which is up to date then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [releases, state.threads]);

  /**
   * Asks what the call waiting would do with the arguments the user edited:
   * nothing runs, and the call waits again under a new confirmation, whose
   * preview is of the edit. A refused edit leaves the confirmation as it was.
   */
  const previewAgain = (editedArgs: Args) => {
    const confirmation = shown.confirmation;
    if (confirmation === null || !confirmation.editable) return undefined;
    const held = heldMessages(shown.messages);
    return perform(confirmation.conversationId, "previewing", async ({ signal, update }) => {
      const result = await client.run(
        confirmation.conversationId,
        {
          held,
          resume: {
            interruptId: confirmation.id,
            preview: true,
            editedArgs,
            pending: { name: confirmation.tool.name, arguments: confirmation.arguments },
          },
        },
        { signal, onEvent: () => undefined },
      );
      if (result.outcome !== "interrupt") return true;
      update((previous) => ({
        ...previous,
        confirmation: {
          ...result.confirmation,
          conversationId: confirmation.conversationId,
          assistantId: confirmation.assistantId,
        },
      }));
      return true;
    });
  };

  /** Stops the operation of the conversation on display, its turn: the others go on. */
  const stop = () => {
    const operation =
      active.current.get(state.selected) ??
      // The latest born under the view.
      [...active.current.values()]
        .reverse()
        .find((running) => running.origin === state.selected && running.key !== running.origin);
    if (operation === undefined) return;
    operation.controller.abort();
    const at = operation.key;
    setState((previous) =>
      changeThread(previous, at, (view) => ({ ...view, notice: "stopping" }), false),
    );
  };

  // What runs or waits in each conversation, by its ID: the list tells it.
  const activity: Record<string, "answering" | "waiting"> = {};
  for (const [key, thread] of Object.entries(state.threads)) {
    if (key === NEW || key === LIST) continue;
    if (thread.pending === "turn" || thread.pending === "confirming") activity[key] = "answering";
    else if (thread.confirmation !== null) activity[key] = "waiting";
  }
  const newPending = state.threads[NEW]?.pending ?? "";
  const anyAnswering =
    Object.values(activity).includes("answering") ||
    newPending === "turn" ||
    newPending === "confirming";
  const anyWaiting = Object.values(activity).includes("waiting");
  // The list read, told with the conversation on display.
  const list = state.threads[LIST];
  const listPending: Pending = list?.pending ?? "";
  const listError: unknown = list?.error ?? null;
  /** The operation and the error of a conversation, such as one being deleted. */
  const threadOf = (id: string) => {
    const thread = state.threads[id];
    return { pending: thread?.pending ?? "", error: thread?.error ?? null };
  };
  const queued: Queued | null =
    shown.queued === null
      ? null
      : { conversationId: shown.conversation?.id ?? null, ...shown.queued };

  return {
    conversations: state.conversations,
    conversation: shown.conversation,
    messages: shown.messages,
    resumed: shown.resumed,
    historyReady: shown.historyReady,
    historyCursor: shown.historyCursor,
    partial: shown.partial,
    pending: shown.pending !== "" ? shown.pending : listPending,
    error: shown.error ?? listError,
    notice: shown.notice,
    confirmation: shown.confirmation,
    ratings: shown.ratings,
    fresh: shown.fresh,
    queued,
    activity,
    anyAnswering,
    anyWaiting,
    ended,
    listPending,
    threadOf,
    startConversation,
    resumeConversation,
    renameConversation,
    deleteConversation,
    refreshConversations,
    loadOlderMessages,
    send,
    stop,
    approve: (editedArgs?: Args) => decide(true, editedArgs),
    reject: () => decide(false),
    previewAgain,
    queue,
    unqueue,
    takeQueued,
    feedbackEnabled,
    /** The models offered, null when none is to choose, and the model the next message goes on. */
    models: modelList,
    model,
    selectModel,
    /** The skills a run may ask, null when none is to ask. */
    skills: skillList,
    rate: (turnId: string, feedback: FeedbackInput) => rateTurn(turnId, feedback),
    unrate: (turnId: string) => rateTurn(turnId, null),
  };
}

export type AssistantChat = ReturnType<typeof useAssistantChat>;
