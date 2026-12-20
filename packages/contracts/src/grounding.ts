export type EvidenceConfidence = {
  rationale: string;
} & ({ label: "low" | "medium" | "high"; score: number } | { label: "ungrounded"; score: null });

/** Present the engine's evidence assessment independently of raw retrieval scores. */
export function formatAnswerEvidence(answer: {
  confidence: EvidenceConfidence;
  citations: readonly { path: string; line: number }[];
  abstained: boolean;
}) {
  const { confidence, citations, abstained } = answer;
  const sources = [...new Set(citations.map(({ path, line }) => `${path}:${line}`))];
  // Older servers returned a numeric placeholder even when nothing matched.
  if (!sources.length) {
    return {
      rating: "Evidence confidence · N/A · Ungrounded",
      rationale: "No supporting local evidence was found.",
      sources: "Sources · None",
    };
  }
  const { label, score } = confidence;
  const rating =
    score === null
      ? "N/A"
      : `${Math.round(score * 100)}/100 · ${label[0].toUpperCase()}${label.slice(1)}`;
  return {
    rating: `Evidence confidence · ${rating}`,
    rationale: confidence.rationale,
    sources: `${abstained ? "Matches only" : "Sources"} · ${sources.join(" · ")}`,
  };
}
