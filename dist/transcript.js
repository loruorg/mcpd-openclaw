/** Reads OpenClaw's transcript messages, and writes them in the shape that chat APIs use. */
/** The largest text that one span holds. */
const MAX_TEXT = 256 * 1024;
/** The largest sum of the prompts that one turn records. Each call repeats what the calls before it sent. */
const MAX_TURN_PROMPTS = 8 * 1024 * 1024;
/** OpenClaw sends this message with each turn. It names the sender, the chat and other sessions. */
const TURN_CONTEXT = 'openclaw.runtime-context';
/** The part of it that brings the result of a sub-agent. */
const TASK_RESULT = '[Internal task completion event]';
/** A block that OpenClaw puts around a message, with the names of the people in the chat. */
const CONTEXT_BLOCK = /^.*⟦openclaw:ctx⟧[ \t]*\r?\n(?:```json\r?\n[\s\S]*?\r?\n```|(?:.+(?:\r?\n|$))*)\s*/gm;
function fields(value) {
    return value !== null && typeof value === 'object' ? value : {};
}
function text(value) {
    return typeof value === 'string' && value !== '' ? value : undefined;
}
/** The text of a message. An image is named and not copied. */
export function proseOf(content) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return '';
    const parts = content.map((part) => {
        const { type, text: prose, mimeType } = fields(part);
        if (type === 'text')
            return text(prose);
        return type === 'image' ? `[${text(mimeType) ?? 'image'}, not recorded]` : undefined;
    });
    return parts.filter((part) => part !== undefined).join('\n\n');
}
export function cut(value) {
    return value.length <= MAX_TEXT ? value : `${value.slice(0, MAX_TEXT)}… [${value.length} characters]`;
}
export class Transcript {
    answers;
    #messages;
    #clean;
    #converted = new Map();
    constructor(messages, clean) {
        this.#messages = messages.map(fields);
        this.#clean = clean;
        this.answers = this.#messages.flatMap((message, index) => {
            const { role, provider, timestamp } = message;
            // OpenClaw writes some answers itself, such as a copy of what the message tool sent.
            if (role !== 'assistant' || provider === 'openclaw' || typeof timestamp !== 'number')
                return [];
            return [{ index, at: timestamp, ...ending(message) }];
        });
    }
    /** The prompt of the turn: the last message of the user before an answer. */
    question(answer) {
        for (let index = answer.index - 1; index >= 0; index--) {
            const message = this.#messages[index];
            if (message?.role === 'user')
                return this.#text(proseOf(message.content));
        }
        return undefined;
    }
    message(answer) {
        return this.#convert(answer.index);
    }
    /**
     * What the model was given before an answer. The oldest messages are left out when it is too large,
     * and `omitted` counts them.
     */
    prompt(answer, system, calls) {
        const messages = [];
        const first = system ? [{ role: 'system', content: this.#text(system) }] : [];
        let room = Math.min(MAX_TEXT, MAX_TURN_PROMPTS / Math.max(1, calls)) - (first[0]?.content.length ?? 0);
        let index = answer.index - 1;
        for (; index >= 0; index--) {
            const message = this.#convert(index);
            if (!message)
                continue;
            room -= sizeOf(message);
            if (room < 0 && messages.length > 0)
                break;
            messages.unshift(message);
        }
        let omitted = 0;
        for (; index >= 0; index--)
            if (this.#convert(index))
                omitted++;
        return { messages: [...first, ...messages], omitted };
    }
    #text(value) {
        return cut(this.#clean(value.replace(CONTEXT_BLOCK, '')));
    }
    #convert(index) {
        if (!this.#converted.has(index))
            this.#converted.set(index, this.#read(this.#messages[index] ?? {}));
        return this.#converted.get(index);
    }
    #read(message) {
        if (message.excludeFromContext === true)
            return undefined;
        const content = this.#text(proseOf(message.content));
        switch (message.role) {
            case 'user':
                return { role: 'user', content };
            case 'assistant': {
                const calls = this.#toolCalls(message.content);
                return { role: 'assistant', content, ...(calls.length > 0 ? { tool_calls: calls } : {}) };
            }
            case 'toolResult': {
                const id = text(message.toolCallId);
                const name = text(message.toolName);
                return { role: 'tool', content, ...(name ? { name } : {}), ...(id ? { tool_call_id: id } : {}) };
            }
            case 'custom':
                if (message.customType === TURN_CONTEXT)
                    return this.#taskResult(message);
                return { role: 'system', content, name: text(message.customType) ?? 'custom' };
            case 'branchSummary':
            case 'compactionSummary':
                return { role: 'system', content: this.#text(text(message.summary) ?? ''), name: message.role };
            case 'bashExecution':
                return {
                    role: 'user',
                    content: this.#text(`$ ${text(message.command) ?? ''}\n${text(message.output) ?? ''}`),
                };
            default:
                return undefined;
        }
    }
    #taskResult(message) {
        const { fragments } = fields(message.details);
        if (!Array.isArray(fragments))
            return undefined;
        const results = fragments
            .map((fragment) => text(fields(fragment).text))
            .filter((part) => part?.startsWith(TASK_RESULT));
        if (results.length === 0)
            return undefined;
        return { role: 'system', content: this.#text(results.join('\n\n')), name: 'task_result' };
    }
    #toolCalls(content) {
        if (!Array.isArray(content))
            return [];
        return content.flatMap((part) => {
            const { type, id, name, arguments: args } = fields(part);
            if (type !== 'toolCall' || typeof name !== 'string')
                return [];
            const call = { name, arguments: this.#text(JSON.stringify(args ?? {})) };
            return [{ id: text(id) ?? '', type: 'function', function: call }];
        });
    }
}
function sizeOf(message) {
    const calls = message.tool_calls ?? [];
    return message.content.length + calls.reduce((sum, call) => sum + call.function.arguments.length, 64);
}
function ending(message) {
    const stopReason = text(message.stopReason);
    const responseId = text(message.responseId);
    const kind = text(message.errorType) ?? text(message.errorCode) ?? 'Error';
    return {
        ...(stopReason ? { stopReason: stopReason === 'toolUse' ? 'tool_calls' : stopReason } : {}),
        ...(responseId ? { responseId } : {}),
        ...(stopReason === 'error' ? { failure: { kind, message: text(message.errorMessage) ?? kind } } : {}),
    };
}
