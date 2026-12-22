/**
 * The part of the optional package that GKE uses. Declared here so the engine
 * compiles without it: it is about 290 MB, and only search by meaning needs it.
 */
declare module "@huggingface/transformers" {
  export const env: { cacheDir: string; allowRemoteModels: boolean };
  export function pipeline(
    task: "feature-extraction",
    model: string,
    options: { dtype: string; session_options?: { intraOpNumThreads?: number } },
  ): Promise<
    (
      texts: string[],
      options: { pooling: "cls"; normalize: boolean },
    ) => Promise<{ data: Float32Array }>
  >;
}
