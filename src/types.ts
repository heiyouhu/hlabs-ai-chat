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

export type ThinkingDepth = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type ToneId =
  'default' | 'professional' | 'friendly' | 'candid' | 'imaginative' | 'efficient' | 'roast';

/** Permission mode for the agent tool-call approval system. */
export type PermissionMode = 'ask' | 'auto' | 'full';

export interface PersonalizationInput {
  tone: ToneId;
  customInstructions?: string;
  /**
   * System prompt of the project (folder) the conversation lives in. Sent per
   * turn rather than stored server-side: projects live in the browser's
   * IndexedDB, and the server stays stateless about who the user is.
   */
  projectInstructions?: string;
}

export interface TextAttachment {
  name: string;
  mimeType: string;
  content: string;
  truncated?: boolean;
}

/** One retrieved knowledge-base chunk the frontend selected for this turn. */
export interface RetrievedBlock {
  source?: string;
  ord?: number;
  content: string;
  score?: number;
}

/**
 * Wire dialect of a custom provider. The chat path only speaks
 * `chat-completions`; the other two are recognized so a mismatch can be
 * refused instead of posted as an OpenAI-shaped body.
 */
export type ApiFormat = 'chat-completions' | 'anthropic-messages' | 'responses';

/** Per-request provider override supplied by the frontend's custom providers. */
export interface ProviderOverride {
  baseUrl?: string;
  apiKey?: string;
  apiFormat?: ApiFormat;
}

/** 深度研究档位：快速（约 2 轮）或深入（默认 5 轮，可配）。 */
export type ResearchDepth = 'quick' | 'deep';

/** 澄清环节里用户的问答回填（随深研请求上行）。 */
export interface ResearchClarification {
  question: string;
  answer: string;
}

export interface ChatRequest extends ProviderOverride {
  messages: ChatMessage[];
  images?: (string | ImageInput)[];
  thinkingDepth?: ThinkingDepth;
  model?: string;
  personalization?: PersonalizationInput;
  attachments?: TextAttachment[];
  retrieved?: RetrievedBlock[];
  forceSearch?: boolean;
  /** 设置面板的联网搜索总开关；false 时不联网（缺省视为开启）。 */
  searchEnabled?: boolean;
  /** 前端设置里保存的 Tavily 密钥；缺省时回退服务器 .env 的 TAVILY_API_KEY。 */
  searchApiKey?: string;
  /** 深度研究模式：多轮检索 + 研究大纲 + 结构化长报告（需联网可用）。 */
  deepResearch?: boolean;
  /** 深度研究档位；缺省 deep。 */
  researchDepth?: ResearchDepth;
  /** 澄清环节用户补充的回答；仅 deepResearch 时有意义。 */
  clarifications?: ResearchClarification[];
  supportsVision?: boolean;
  /**
   * The selected model's context window in tokens, as configured by the client.
   * The pipeline budgets the prompt against it; without it the server either
   * looks the model up in the public catalog or falls back to the fixed budget.
   */
  contextWindow?: number;
  /**
   * Tool calling for this turn. Absent/false keeps the classic pipeline
   * (no tools, no loop); `toolsEnabled` asks the server to advertise its
   * built-in tools and run the tool loop.
   */
  toolSettings?: ToolSettings;
}

/** Turn-scoped tool settings carried on a chat request (validated per turn). */
export interface ToolSettings {
  toolsEnabled?: boolean;
  /** Upper bound on tool rounds per turn — a runaway loop is a bill, not a bug. */
  maxToolRounds?: number;
}

export interface TavilyResult {
  title: string;
  url: string;
  content: string;
  /** Full page text when the search ran with includeRawContent (deep research). */
  rawContent?: string;
  publishedDate?: string;
}

export interface TavilyResponse {
  answer: string | null;
  results: TavilyResult[];
}
