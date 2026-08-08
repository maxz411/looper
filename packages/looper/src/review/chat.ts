import type { ReviewFile, ReviewScope } from "./files.ts";
import { reviewFileDisplayPath, reviewFileStatusLabel, reviewScopeLabel } from "./files.ts";

export type ReviewChatRole = "user" | "assistant" | "system";

function reviewChatRoleLabel(role: ReviewChatRole): string {
	switch (role) {
		case "user":
			return "user";
		case "assistant":
			return "assistant";
		case "system":
			return "system";
	}
}

export interface ReviewChatMessage {
	role: ReviewChatRole;
	text: string;
}

export interface ReviewChatPrompt {
	scope: ReviewScope;
	selectedFile: ReviewFile | undefined;
	recentMessages: ReviewChatMessage[];
	userMessage: string;
	includeHistory: boolean;
}

export function buildReviewPrompt(input: ReviewChatPrompt): string {
	let prompt = "";
	prompt += "You are helping review a code diff from inside Looper review mode.\n";
	prompt += "You are in read-only mode. Inspect the repository if needed, but do not edit files.\n";
	prompt += "Keep answers concise, concrete, and grounded in the codebase.\n\n";
	prompt += `Review scope: ${reviewScopeLabel(input.scope)}\n`;
	if (input.selectedFile !== undefined) {
		prompt += `Selected file: ${reviewFileDisplayPath(input.selectedFile)}\n`;
		prompt += `Selected file status: ${reviewFileStatusLabel(input.selectedFile.status)}\n`;
	} else {
		prompt += "Selected file: none\n";
	}

	if (input.includeHistory) {
		const history = input.recentMessages.slice(-8);
		if (history.length > 0) {
			prompt += "\nRecent review chat:\n";
			for (const message of history) {
				prompt += reviewChatRoleLabel(message.role);
				prompt += ": ";
				prompt += message.text.trim();
				prompt += "\n";
			}
		}
	}

	prompt += "\nUser question:\n";
	prompt += input.userMessage.trim();
	return prompt;
}
