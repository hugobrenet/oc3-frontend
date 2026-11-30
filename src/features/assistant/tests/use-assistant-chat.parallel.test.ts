import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { AssistantError, type RunResult, type StoredMessage } from "../assistant-client";
import { useAssistantChat } from "../use-assistant-chat";
import { aborted, completed, fakeClient, started, text, type FakeClient } from "./fake-client";

const first = { id: "first", title: "First diagnostic" };
const second = { id: "second", title: "Second diagnostic" };
const saved = (id: string, modelId?: string): StoredMessage[] => [
  {
    id: `${id}-turn:1`,
    turnId: `${id}-turn`,
    role: "user",
    text: `Asked in ${id}`,
    createdAt: "2026-11-30T10:00:00Z",
  },
  {
    id: `${id}-turn:2`,
    turnId: `${id}-turn`,
    role: "assistant",
    text: `Answered in ${id}`,
    createdAt: "2026-11-30T10:00:01Z",
    ...(modelId !== undefined ? { modelId } : {}),
  },
];

// Each conversation holds its own thread: a turn streams into its own while the
// user reads or runs a turn in another.
describe("useAssistantChat, several conversations", () => {
  let client: FakeClient;
  // The runs started, by conversation: each ends when the test says.
  let runs: Record<string, () => void>;
  beforeEach(() => {
    runs = {};
    client = fakeClient([first, second]);
    client.createConversation.mockResolvedValue({ id: "created", title: "" });
    client.getMessages.mockImplementation((id) =>
      Promise.resolve({ messages: saved(id), nextCursor: "" }),
    );
    client.run.mockImplementation(
      (id, _input, options) =>
        new Promise<RunResult>((resolve, reject) => {
          options?.onEvent?.(started());
          for (const event of text(`Working in ${id}`, `${id}-live:2`)) options?.onEvent?.(event);
          runs[id] = () => {
            resolve(completed(`${id}-live`));
          };
          options?.signal?.addEventListener("abort", () => {
            reject(aborted());
          });
        }),
    );
  });
  const setup = async () => {
    const hook = renderHook(() => useAssistantChat(client));
    await waitFor(() => {
      expect(hook.result.current.pending).toBe("");
    });
    return hook;
  };
  type Hook = Awaited<ReturnType<typeof setup>>["result"];
  const open = async (result: Hook, id: string) => {
    await act(async () => {
      await result.current.resumeConversation(id);
    });
  };
  const end = async (id: string, sent?: Promise<unknown>) => {
    await act(async () => {
      runs[id]?.();
      await sent;
    });
  };

  // The confirmation a call of `first` waits on.
  const confirmation = {
    id: "confirmation-1",
    turnId: "first-turn-2",
    tool: { name: "update_node", title: "Update a node", destructive: true },
    arguments: { node: "n1" },
    expiresAt: "2026-11-30T12:00:00Z",
    editable: false,
  };
  // The next run answers, then waits on the confirmation.
  const waitOnce = () => {
    client.run.mockImplementationOnce((_id, _input, options) => {
      options?.onEvent?.(started());
      for (const event of text("I will update n1", "first-turn-2:2")) options?.onEvent?.(event);
      return Promise.resolve({
        type: "RUN_FINISHED",
        outcome: "interrupt",
        turnId: "first-turn-2",
        tokens: null,
        startedAt: null,
        endedAt: null,
        confirmation,
      } as unknown as RunResult);
    });
  };
  const ask = async (result: Hook, prompt: string) => {
    await act(async () => {
      await result.current.send(prompt);
    });
  };

  it("reads another conversation while a turn runs, and finds the turn on coming back", async () => {
    const { result } = await setup();
    await open(result, "first");
    let sent: Promise<unknown> | undefined;
    act(() => {
      sent = result.current.send("Why is it down?");
    });
    await waitFor(() => {
      expect(result.current.pending).toBe("turn");
    });
    expect(result.current.activity).toEqual({ first: "answering" });
    expect(result.current.anyAnswering).toBe(true);
    await open(result, "second");
    expect(result.current.conversation).toMatchObject({ id: "second" });
    expect(result.current.pending).toBe("");
    expect(result.current.messages.map((message) => message.text)).toEqual([
      "Asked in second",
      "Answered in second",
    ]);
    expect(result.current.activity).toEqual({ first: "answering" });
    // Back to it while it runs: shown as it streams, not read again.
    const reads = client.getMessages.mock.calls.length;
    await open(result, "first");
    expect(client.getMessages.mock.calls.length).toBe(reads);
    expect(result.current.messages.at(-1)).toMatchObject({
      text: "Working in first",
      status: "running",
    });
    await end("first", sent);
    expect(result.current.messages.at(-1)).toMatchObject({
      text: "Working in first",
      status: "completed",
    });
    expect(result.current.activity).toEqual({});
    expect(result.current.anyAnswering).toBe(false);
  });

  it("runs two turns side by side, and stops the one on display only", async () => {
    const { result } = await setup();
    await open(result, "first");
    let one: Promise<unknown> | undefined, two: Promise<unknown> | undefined;
    act(() => {
      one = result.current.send("First question");
    });
    await waitFor(() => {
      expect(result.current.pending).toBe("turn");
    });
    await open(result, "second");
    act(() => {
      two = result.current.send("Second question");
    });
    await waitFor(() => {
      expect(result.current.activity).toEqual({ first: "answering", second: "answering" });
    });
    expect(client.run.mock.calls.map(([id]) => id)).toEqual(["first", "second"]);
    await act(async () => {
      result.current.stop();
      await two;
    });
    expect(result.current.messages.at(-1)).toMatchObject({ status: "stopped" });
    expect(result.current.activity).toEqual({ first: "answering" });
    await end("first", one);
    expect(result.current.activity).toEqual({});
  });

  it("starts a new conversation while a turn runs in another", async () => {
    const { result } = await setup();
    await open(result, "first");
    let one: Promise<unknown> | undefined, two: Promise<unknown> | undefined;
    act(() => {
      one = result.current.send("First question");
    });
    await waitFor(() => {
      expect(result.current.pending).toBe("turn");
    });
    act(() => {
      result.current.startConversation();
    });
    expect(result.current.conversation).toBeNull();
    expect(result.current.pending).toBe("");
    act(() => {
      two = result.current.send("A new question");
    });
    await waitFor(() => {
      expect(result.current.conversation).toMatchObject({ id: "created" });
    });
    expect(result.current.fresh).toBe(true);
    expect(result.current.activity).toEqual({ first: "answering", created: "answering" });
    expect(result.current.messages[0]).toMatchObject({ role: "user", text: "A new question" });
    await end("created", two);
    await end("first", one);
    expect(result.current.activity).toEqual({});
    expect(result.current.conversation).toMatchObject({ id: "created" });
  });

  it("does not delete a conversation under the turn that runs in it", async () => {
    const { result } = await setup();
    await open(result, "first");
    let sent: Promise<unknown> | undefined;
    act(() => {
      sent = result.current.send("Why is it down?");
    });
    await waitFor(() => {
      expect(result.current.pending).toBe("turn");
    });
    await open(result, "second");
    await act(async () => {
      await result.current.deleteConversation("first");
    });
    expect(client.deleteConversation).not.toHaveBeenCalled();
    await act(async () => {
      await result.current.deleteConversation("second");
    });
    expect(client.deleteConversation).toHaveBeenCalledWith("second", expect.anything());
    expect(result.current.conversation).toBeNull();
    await end("first", sent);
  });

  it("keeps the model chosen in each conversation", async () => {
    client.getCapabilities.mockResolvedValue({ feedback: false, models: true, skills: false });
    client.listModels.mockResolvedValue([
      { id: "small", label: "Small", default: true, ready: true },
      { id: "big", label: "Big", default: false, ready: true },
    ]);
    client.getMessages.mockImplementation((id) =>
      Promise.resolve({
        messages: saved(id, id === "second" ? "small" : undefined),
        nextCursor: "",
      }),
    );
    const { result } = await setup();
    await waitFor(() => {
      expect(result.current.models).toHaveLength(2);
    });
    await open(result, "first");
    let sent: Promise<unknown> | undefined;
    act(() => {
      result.current.selectModel("big");
    });
    act(() => {
      sent = result.current.send("Why is it down?");
    });
    await waitFor(() => {
      expect(result.current.pending).toBe("turn");
    });
    expect(client.run.mock.calls[0]?.[1]).toMatchObject({ model: "big" });
    // The other conversation goes on with the model of its last turn.
    await open(result, "second");
    expect(result.current.model).toBe("small");
    act(() => {
      result.current.selectModel("small");
    });
    await open(result, "first");
    expect(result.current.model).toBe("big");
    await end("first", sent);
  });

  it("clears an error of the list with the next operation", async () => {
    client.listConversations.mockRejectedValueOnce(new AssistantError("http_error", 500));
    const { result } = await setup();
    expect(result.current.error).toBeInstanceOf(AssistantError);
    await open(result, "first");
    expect(result.current.error).toBeNull();
  });

  it("keeps a turn that failed out of sight until it is shown", async () => {
    const { result } = await setup();
    await open(result, "first");
    client.run.mockImplementationOnce(
      (_id, _input, options) =>
        new Promise<RunResult>((_resolve, reject) => {
          options?.onEvent?.(started());
          for (const event of text("Partial", "first-live:2")) options?.onEvent?.(event);
          runs.first = () => {
            reject(new AssistantError("http_error", 500));
          };
        }),
    );
    let sent: Promise<unknown> | undefined;
    act(() => {
      sent = result.current.send("Why is it down?");
    });
    await waitFor(() => {
      expect(result.current.pending).toBe("turn");
    });
    await open(result, "second");
    await end("first", sent);
    expect(result.current.ended.failed).toBe(true);
    // Another view meanwhile, which drops the conversations left idle.
    act(() => {
      result.current.startConversation();
    });
    const reads = client.getMessages.mock.calls.length;
    await open(result, "first");
    expect(client.getMessages.mock.calls.length).toBe(reads);
    expect(result.current.messages.at(-2)).toMatchObject({ role: "user", text: "Why is it down?" });
    expect(result.current.messages.at(-1)).toMatchObject({ text: "Partial", status: "failed" });
    expect(result.current.error).toBeInstanceOf(AssistantError);
  });

  it("sends the message queued in a conversation once its turn ends, another on display", async () => {
    const { result } = await setup();
    await open(result, "first");
    let sent: Promise<unknown> | undefined;
    act(() => {
      sent = result.current.send("First question");
    });
    await waitFor(() => {
      expect(result.current.pending).toBe("turn");
    });
    act(() => {
      result.current.queue("Then this");
    });
    expect(result.current.queued).toMatchObject({ conversationId: "first", text: "Then this" });
    await open(result, "second");
    expect(result.current.queued).toBeNull();
    await end("first", sent);
    await waitFor(() => {
      expect(client.run).toHaveBeenCalledTimes(2);
    });
    expect(client.run.mock.calls[1]?.[0]).toBe("first");
    expect(client.run.mock.calls[1]?.[1]).toMatchObject({ prompt: "Then this" });
    expect(result.current.conversation).toMatchObject({ id: "second" });
    expect(result.current.activity).toEqual({ first: "answering" });
    await end("first");
    await waitFor(() => {
      expect(result.current.activity).toEqual({});
    });
  });

  it("tells a failure once no turn runs, whatever ends after it", async () => {
    const { result } = await setup();
    await open(result, "first");
    client.run.mockImplementationOnce(
      (_id, _input, options) =>
        new Promise<RunResult>((_resolve, reject) => {
          options?.onEvent?.(started());
          runs.first = () => {
            reject(new AssistantError("http_error", 500));
          };
        }),
    );
    let one: Promise<unknown> | undefined, two: Promise<unknown> | undefined;
    act(() => {
      one = result.current.send("First question");
    });
    await waitFor(() => {
      expect(result.current.pending).toBe("turn");
    });
    await open(result, "second");
    act(() => {
      two = result.current.send("Second question");
    });
    await waitFor(() => {
      expect(result.current.activity).toEqual({ first: "answering", second: "answering" });
    });
    await end("first", one);
    await end("second", two);
    expect(result.current.ended).toEqual({ count: 2, failed: true });
  });

  it("keeps the action waiting when the agent refuses the decision for a while", async () => {
    const { result } = await setup();
    await open(result, "first");
    waitOnce();
    await act(async () => {
      await result.current.send("Set the team of n1");
    });
    expect(result.current.confirmation).toMatchObject({ id: "confirmation-1" });
    client.run.mockRejectedValueOnce(new AssistantError("too_many_user_requests", 429));
    await act(async () => {
      await result.current.approve();
    });
    expect(result.current.confirmation).toMatchObject({ id: "confirmation-1" });
    expect(result.current.messages.at(-1)).toMatchObject({ status: "awaiting_confirmation" });
    expect(result.current.error).toMatchObject({ code: "too_many_user_requests" });
    expect(result.current.activity).toEqual({ first: "waiting" });
  });
  it("shows a conversation waiting on a call as it was, its question and answer kept", async () => {
    const { result } = await setup();
    await open(result, "first");
    waitOnce();
    await ask(result, "Set the team of n1");
    expect(result.current.confirmation).toMatchObject({ id: "confirmation-1" });
    client.getConversation.mockImplementation((id) =>
      Promise.resolve({
        conversation: [first, second].find((item) => item.id === id) ?? { id, title: "" },
        confirmation: id === "first" ? (confirmation as never) : null,
      }),
    );
    await open(result, "second");
    expect(result.current.activity).toEqual({ first: "waiting" });
    const reads = client.getMessages.mock.calls.length;
    await open(result, "first");
    // The same call waits: the history, which holds no turn waiting, is not read.
    expect(client.getMessages.mock.calls.length).toBe(reads);
    expect(result.current.messages.slice(-2)).toMatchObject([
      { role: "user", text: "Set the team of n1" },
      { role: "assistant", text: "I will update n1", status: "awaiting_confirmation" },
    ]);
    expect(result.current.confirmation).toMatchObject({ id: "confirmation-1" });
  });

  it("reads a waiting conversation again when its call no longer waits", async () => {
    const { result } = await setup();
    await open(result, "first");
    waitOnce();
    await ask(result, "Set the team of n1");
    await open(result, "second");
    // Decided elsewhere: the agent tells no call waiting.
    await open(result, "first");
    expect(result.current.confirmation).toBeNull();
    expect(result.current.messages.map((message) => message.text)).toEqual([
      "Asked in first",
      "Answered in first",
    ]);
    expect(result.current.activity).toEqual({});
  });

  it("keeps telling a call waiting when its read is left", async () => {
    let release: (() => void) | undefined;
    const { result } = await setup();
    await open(result, "first");
    waitOnce();
    await ask(result, "Set the team of n1");
    await open(result, "second");
    client.getConversation.mockImplementationOnce(
      (id) =>
        new Promise((resolve) => {
          release = () => {
            resolve({
              conversation: { id, title: "First diagnostic" },
              confirmation: confirmation as never,
            });
          };
        }),
    );
    act(() => {
      void result.current.resumeConversation("first");
    });
    act(() => {
      result.current.startConversation();
    });
    await act(async () => {
      release?.();
      await Promise.resolve();
    });
    expect(result.current.activity).toEqual({ first: "waiting" });
    expect(result.current.anyWaiting).toBe(true);
  });

  it("keeps the action waiting when the relay cannot reach the agent", async () => {
    const { result } = await setup();
    await open(result, "first");
    waitOnce();
    await ask(result, "Set the team of n1");
    client.run.mockRejectedValueOnce(new AssistantError("assistant_unreachable", 502));
    await act(async () => {
      await result.current.approve();
    });
    expect(result.current.confirmation).toMatchObject({ id: "confirmation-1" });
    expect(result.current.messages.at(-1)).toMatchObject({ status: "awaiting_confirmation" });
    expect(result.current.activity).toEqual({ first: "waiting" });
  });

  it("queues again a turn refused at the limit of the user's turns", async () => {
    const { result } = await setup();
    await open(result, "first");
    const before = result.current.messages.length;
    client.run.mockRejectedValueOnce(new AssistantError("too_many_user_requests", 429));
    await ask(result, "A third question");
    expect(result.current.queued).toMatchObject({
      conversationId: "first",
      text: "A third question",
    });
    expect(result.current.messages).toHaveLength(before);
    expect(result.current.error).toMatchObject({ code: "too_many_user_requests" });
    // No failure to tell once the turns end.
    expect(result.current.ended.failed).toBe(false);
  });

  it("starts the empty view again after a first message whose conversation failed", async () => {
    client.createConversation.mockRejectedValueOnce(new AssistantError("conversation_quota", 409));
    const { result } = await setup();
    await ask(result, "First question");
    expect(result.current.messages[0]).toMatchObject({ text: "First question" });
    expect(result.current.error).toMatchObject({ code: "conversation_quota" });
    act(() => {
      result.current.startConversation();
    });
    expect(result.current.messages).toEqual([]);
    expect(result.current.error).toBeNull();
  });

  it("shows a first message failed out of sight on coming back to the empty view", async () => {
    let refuse: (() => void) | undefined;
    client.createConversation.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          refuse = () => {
            reject(new AssistantError("conversation_quota", 409));
          };
        }),
    );
    const { result } = await setup();
    let sent: Promise<unknown> | undefined;
    act(() => {
      sent = result.current.send("First question");
    });
    await open(result, "first");
    await act(async () => {
      refuse?.();
      await sent;
    });
    act(() => {
      result.current.startConversation();
    });
    expect(result.current.messages[0]).toMatchObject({ text: "First question" });
    expect(result.current.error).toMatchObject({ code: "conversation_quota" });
  });

  it("is fresh only while the first turn shows the conversation it created", async () => {
    const { result } = await setup();
    let sent: Promise<unknown> | undefined;
    act(() => {
      sent = result.current.send("First question");
    });
    await waitFor(() => {
      expect(result.current.conversation).toMatchObject({ id: "created" });
    });
    expect(result.current.fresh).toBe(true);
    act(() => {
      result.current.startConversation();
    });
    await open(result, "created");
    expect(result.current.conversation).toMatchObject({ id: "created" });
    expect(result.current.fresh).toBe(false);
    await end("created", sent);
  });
});
