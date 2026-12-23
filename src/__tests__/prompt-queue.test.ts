import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { PromptQueueSession } from "../conversation/prompt-queue.js";
import type { AgyHubConversation } from "../connections/local/agy-hub.js";
import type { Conversation } from "../conversation/conversation.js";
import { Text, UsageMetadata } from "../types.js";

describe("PromptQueueSession (multi-turn sequential queue)", () => {
  it("runs multiple enqueued prompts strictly sequentially in FIFO order until empty", async () => {
    const order: string[] = [];
    let activeConcurrency = 0;
    let maxConcurrency = 0;

    const queue = PromptQueueSession.fromRunner({
      async runTurn(prompt, ctx) {
        activeConcurrency++;
        maxConcurrency = Math.max(maxConcurrency, activeConcurrency);
        order.push(`start:${String(prompt)}`);
        ctx.emitChunk(new Text({ stepIndex: 0, text: `reply:${String(prompt)}` }));
        await new Promise((r) => setTimeout(r, 15));
        order.push(`end:${String(prompt)}`);
        activeConcurrency--;
        return { text: `reply:${String(prompt)}`, usage: new UsageMetadata({ totalTokenCount: 10 }) };
      },
    });

    const drainedEvents: Array<{ completed: number; failed: number; cancelled: number }> = [];
    queue.on("queueDrained", (stats) => drainedEvents.push(stats));

    const h1 = queue.enqueue("Turn 1", { id: "t1", label: "First" });
    const h2 = queue.enqueue("Turn 2", { id: "t2", label: "Second" });
    const h3 = queue.enqueue("Turn 3", { id: "t3", label: "Third" });

    expect(queue.isBusy).toBe(true);
    expect(queue.snapshot().pendingCount).toBeGreaterThanOrEqual(2);

    const [r1, r2, r3] = await Promise.all([h1.promise, h2.promise, h3.promise]);
    await queue.waitForDrain();

    expect(maxConcurrency).toBe(1);
    expect(order).toEqual([
      "start:Turn 1",
      "end:Turn 1",
      "start:Turn 2",
      "end:Turn 2",
      "start:Turn 3",
      "end:Turn 3",
    ]);
    expect(r1.status).toBe("completed");
    expect(r1.text).toBe("reply:Turn 1");
    expect(r2.text).toBe("reply:Turn 2");
    expect(r3.text).toBe("reply:Turn 3");
    expect(queue.isBusy).toBe(false);
    expect(drainedEvents).toEqual([{ completed: 3, failed: 0, cancelled: 0 }]);
  });

  it("supports dynamically enqueuing additional turns while an earlier turn is running", async () => {
    const completed: string[] = [];
    let queueRef!: PromptQueueSession;

    queueRef = PromptQueueSession.fromRunner({
      async runTurn(prompt) {
        if (prompt === "Initial") {
          queueRef.enqueue("Follow-up enqueued mid-turn");
        }
        await new Promise((r) => setTimeout(r, 10));
        completed.push(String(prompt));
        return { text: `ok:${String(prompt)}` };
      },
    });

    queueRef.enqueue("Initial");
    await queueRef.waitForDrain();

    expect(completed).toEqual(["Initial", "Follow-up enqueued mid-turn"]);
    expect(queueRef.snapshot().completedCount).toBe(2);
  });

  it("isolates turn errors by default (continueOnError=true) and supports stop-on-error", async () => {
    const qContinue = PromptQueueSession.fromRunner(
      {
        async runTurn(prompt) {
          if (prompt === "Boom") throw new Error("upstream failed");
          return { text: `done:${String(prompt)}` };
        },
      },
      { continueOnError: true },
    );
    const [a, b] = qContinue.enqueueMany(["Boom", "AfterBoom"]);
    const [ra, rb] = await Promise.all([a!.promise, b!.promise]);
    expect(ra.status).toBe("failed");
    expect(ra.error?.message).toContain("upstream failed");
    expect(rb.status).toBe("completed");
    expect(rb.text).toBe("done:AfterBoom");

    const qStop = PromptQueueSession.fromRunner(
      {
        async runTurn(prompt) {
          if (prompt === "Boom") throw new Error("halt");
          return { text: "unreachable" };
        },
      },
      { continueOnError: false },
    );
    const [s1, s2] = qStop.enqueueMany(["Boom", "Skipped"]);
    const [rs1, rs2] = await Promise.all([s1!.promise, s2!.promise]);
    expect(rs1.status).toBe("failed");
    expect(rs2.status).toBe("cancelled");
  });

  it("cancels queued prompts immediately and cancels active turns cleanly", async () => {
    const cancelSpy = vi.fn();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const queue = PromptQueueSession.fromRunner({
      async runTurn(prompt, ctx) {
        if (prompt === "Slow") {
          await firstGate;
          if (ctx.signal.aborted) {
            return { text: "partial" };
          }
        }
        return { text: `ok:${String(prompt)}` };
      },
      cancelActiveTurn: cancelSpy,
    });

    const h1 = queue.enqueue("Slow", { id: "slow-1" });
    const h2 = queue.enqueue("QueuedCancelMe", { id: "q-2" });
    const h3 = queue.enqueue("KeepMe", { id: "q-3" });

    // Cancel pending h2 before it starts
    expect(h2.cancel()).toBe(true);
    const r2 = await h2.promise;
    expect(r2.status).toBe("cancelled");

    // Cancel running h1
    expect(queue.cancel("slow-1")).toBe(true);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    releaseFirst();

    const [r1, r3] = await Promise.all([h1.promise, h3.promise]);
    await queue.waitForDrain();
    expect(r1.status).toBe("cancelled");
    expect(r3.status).toBe("completed");
    expect(r3.text).toBe("ok:KeepMe");
  });

  it("binds cleanly to Layer 2 Conversation via fromConversation()", async () => {
    const sent: unknown[] = [];
    const mockConv = {
      getLastStructuredOutput() {
        return { ok: true };
      },
      lastTurnUsage: new UsageMetadata({ totalTokenCount: 42 }),
      async send(prompt: unknown) {
        sent.push(prompt);
      },
      async *receiveChunks() {
        const cur = String(sent[sent.length - 1]);
        yield new Text({ stepIndex: 0, text: `conv:${cur}` });
      },
      async cancel() {},
    } as unknown as Conversation;

    const streamed: string[] = [];
    const queue = PromptQueueSession.fromConversation(mockConv);
    const h1 = queue.enqueue("One", {
      onChunk(c) {
        if (c instanceof Text) streamed.push(c.text);
      },
    });
    const h2 = queue.enqueue("Two");

    const [r1, r2] = await Promise.all([h1.promise, h2.promise]);
    expect(sent).toEqual(["One", "Two"]);
    expect(r1.text).toBe("conv:One");
    expect(r1.structuredOutput).toEqual({ ok: true });
    expect(r1.usage?.totalTokenCount).toBe(42);
    expect(r2.text).toBe("conv:Two");
    expect(streamed).toEqual(["conv:One"]);
  });

  it("binds cleanly to AgyHubConversation via fromHubConversation()", async () => {
    class MockHubConv extends EventEmitter {
      isIdle = true;
      sent: unknown[] = [];
      async send(content: unknown) {
        this.sent.push(content);
        this.isIdle = false;
        queueMicrotask(() => {
          this.emit("running", true);
          this.emit("step", {
            trajectoryId: "c1",
            isSubagent: false,
            stepIndex: 0,
            replay: false,
            step: { plannerResponse: { response: `hub:${String(content)}` } },
          });
          this.emit("running", false);
          this.isIdle = true;
          this.emit("idle");
        });
      }
      async cancel() {}
    }

    const mockHub = new MockHubConv();
    const queue = PromptQueueSession.fromHubConversation(mockHub as unknown as AgyHubConversation);
    const [h1, h2] = queue.enqueueMany(["Alpha", "Beta"]);
    const [r1, r2] = await Promise.all([h1!.promise, h2!.promise]);
    expect(mockHub.sent).toEqual(["Alpha", "Beta"]);
    expect(r1.text).toBe("hub:Alpha");
    expect(r2.text).toBe("hub:Beta");
  });
});
