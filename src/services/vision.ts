import type { ImageInput } from '../types.js';
import { chatComplete } from '../providers/openai-compatible.js';
import { hasCredentials, type ChatCredentials } from '../providers/credentials.js';

const DESCRIBE_TIMEOUT_MS = 60_000;
const PROMPT = '简要描述这张图片的核心内容。有文字则完整提取。';

async function describeImage(
  image: ImageInput,
  credentials: ChatCredentials,
  signal?: AbortSignal
): Promise<string> {
  const result = await chatComplete(
    [
      {
        role: 'user',
        content: [
          { type: 'text', text: PROMPT },
          { type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.data}` } },
        ],
      },
    ],
    {
      credentials,
      temperature: 0,
      reasoning_effort: 'low',
      max_tokens: 1024,
      timeoutMs: DESCRIBE_TIMEOUT_MS,
      signal,
    }
  );
  return result.content;
}

/** Describe images concurrently; joins descriptions with numbered separators. */
export async function describeImages(
  images: ImageInput[],
  credentials: ChatCredentials,
  signal?: AbortSignal
): Promise<string> {
  if (images.length === 0) return '';
  if (!hasCredentials(credentials)) {
    throw new Error('未配置可用的视觉模型，无法分析图片');
  }
  if (images.length === 1) return describeImage(images[0], credentials, signal);

  const parts = await Promise.all(
    images.map(
      async (image, i) => `[图片 ${i + 1}]\n${await describeImage(image, credentials, signal)}`
    )
  );
  return parts.join('\n\n');
}
