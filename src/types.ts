/** Multimodal content parts (OpenAI-compatible vision messages). */
export type ContentPart =
  { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

export type MessageContent = string | ContentPart[];

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/**
 * A chat message in OpenAI chat-completions shape.
 *
 * `tool_calls` / `reasoning` only appear on assistant messages produced by the
 * agent loop; `tool_call_id` / `name` only on tool-result messages.
 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: MessageContent | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  reasoning?: string;
}

export interface ImageInput {
  data: string;
  mimeType: string;
}

export type ThinkingDepth = 'none' | 'high' | 'max';

export type ToneId =
  'default' | 'professional' | 'friendly' | 'candid' | 'imaginative' | 'efficient' | 'roast';

/** Permission mode for the agent tool-call approval system. */
export type PermissionMode = 'ask' | 'auto' | 'full';

export interface PersonalizationInput {
  tone: ToneId;
  customInstructions?: string;
}

export interface TextAttachment {
  name: string;
  mimeType: string;
  content: string;
  truncated?: boolean;
}

/** Per-request provider override supplied by the frontend's custom providers. */
export interface ProviderOverride {
  baseUrl?: string;
  apiKey?: string;
}

export interface ChatRequest extends ProviderOverride {
  messages: ChatMessage[];
  images?: (string | ImageInput)[];
  thinkingDepth?: ThinkingDepth;
  model?: string;
  personalization?: PersonalizationInput;
  attachments?: TextAttachment[];
}

export interface TavilyResult {
  title: string;
  url: string;
  content: string;
}

export interface TavilyResponse {
  answer: string | null;
  results: TavilyResult[];
}
