/**
 * The part of the optional package that GKE uses. Declared here so the engine
 * compiles without it: it is about 290 MB, and only search by meaning needs it.
 */
declare module "@huggingface/transformers" {
  export const env: { cacheDir: string; allowRemoteModels: boolean };
  interface LoadOptions {
    dtype: string;
    session_options?: { intraOpNumThreads?: number };
  }
  type Tokens = Record<string, unknown>;
  export const AutoTokenizer: {
    from_pretrained(
      model: string,
    ): Promise<
      (
        texts: string[],
        options: { text_pair: string[]; padding: boolean; truncation: boolean; max_length: number },
      ) => Tokens
    >;
  };
  export const AutoModelForSequenceClassification: {
    from_pretrained(
      model: string,
      options: LoadOptions,
    ): Promise<(tokens: Tokens) => Promise<{ logits: { data: Float32Array } }>>;
  };
  export function pipeline(
    task: "feature-extraction",
    model: string,
    options: LoadOptions,
  ): Promise<
    (
      texts: string[],
      options: { pooling: "cls"; normalize: boolean },
    ) => Promise<{ data: Float32Array }>
  >;
}
