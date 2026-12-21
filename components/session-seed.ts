import type { ComponentProps } from "react";
import { unpackSessionMessages, type DispatchJobStatus, type LhMessage, type SessionViewMessage } from "@/src/core";
import type { ComposerModelDisplay } from "./model-picker";

interface SessionSeedInput {
	messages: readonly SessionViewMessage[];
	jobs: DispatchJobStatus[];
	modelDisplay: ComponentProps<typeof ComposerModelDisplay>["seed"];
}

interface SessionSeed {
	messages: LhMessage[];
	jobs: DispatchJobStatus[];
	modelDisplay: ComponentProps<typeof ComposerModelDisplay>["seed"];
}

// Pass the JSON text through Flight, not the native object graph. The client
// must start with the same values as a GET JSON read; Flight's object reviver
// and large-text encoding have different semantics. Job and model display
// seeds also join by identity with transcript and settings reads.
export function serializeSessionSeed(seed: SessionSeedInput): string {
	return JSON.stringify(seed);
}

export function parseSessionSeed(json: string): SessionSeed {
	const raw = JSON.parse(json) as SessionSeedInput;
	return { ...raw, messages: unpackSessionMessages(raw.messages) };
}
