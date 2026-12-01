export interface MediaServiceConfig {
    baseUrl: string;
    model: string;
    /** 支持字符串或异步函数；函数形式用于只有回退到原有服务时才解析凭据。 */
    apiKey?: string | (() => Promise<string | undefined>);
    timeoutMs: number;
    /** 为 false 时不回退原有 OCR，MinerU 不可用即报错。 */
    allowLegacyOcr?: boolean;
    mineruEnabled?: boolean;
    mineruBaseUrl?: string;
    mineruMaxBytes?: number;
    mineruTimeoutMs?: number;
    mineruLanguage?: string;
}
/** 识别公开图片 URL 中的文字：优先 MinerU 官方 Agent API，失败时回退 OpenAI 兼容视觉接口。 */
export declare function recognizeImageUrl(config: MediaServiceConfig, imageUrl: string): Promise<string>;
/** 直接识别本地图片字节，供本地文件导入和设置页上传复用。 */
export declare function recognizeImageBytes(config: MediaServiceConfig, bytes: Uint8Array, contentType?: string, fileName?: string): Promise<string>;
/** 使用 OpenAI 兼容 audio/transcriptions 接口转写可直接下载的音频 URL。 */
export declare function transcribeAudioUrl(config: MediaServiceConfig, audioUrl: string): Promise<string>;
/** 直接转写本地音频字节，供本地文件导入和设置页上传复用。 */
export declare function transcribeAudioBytes(config: MediaServiceConfig, bytes: Uint8Array, contentType?: string, filename?: string): Promise<string>;
