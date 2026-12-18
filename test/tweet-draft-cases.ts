// Byte-for-byte formatting fixture shared by the CLI-side formatDrafts
// coverage (tweet-tool.test.ts) and the server-side formatTweetDraftsText
// coverage (apps/server/test/tweet.test.ts): rounding at the 0.785 float
// boundary, gate exactly 1.0 vs below, multiple violations vs the `soft`
// fallback, and the unchecked/ok/flagged logic labels.
export const FORMAT_DRAFTS = [
  {
    text: "just shipped a 50-question éval from real prod bugs — 汉字 stays exact",
    human_score: 0.785,
    gate_score: 1.0,
    violations: [],
    spark_faithful: true,
    logic_ok: true,
    logic_faithful: true,
  },
  {
    text: "ranked second, with gate violations",
    human_score: 0.7849,
    gate_score: 0.999,
    violations: ["em_dash", "hype_words"],
    spark_faithful: true,
    logic_ok: true,
    logic_faithful: false,
  },
  {
    text: "soft gate warning, failed logic check",
    human_score: 0.5,
    gate_score: 0.5,
    violations: [],
    spark_faithful: false,
    logic_ok: false,
    logic_faithful: true,
  },
  {
    text: "logic check never ran",
    human_score: 1.0,
    gate_score: 1.0,
    violations: [],
    spark_faithful: true,
    logic_ok: null,
    logic_faithful: null,
  },
];

export const FORMATTED_OPTIONS = [
  "Option 1 (human: 79%, gate: clean, logic: ok):\njust shipped a 50-question éval from real prod bugs — 汉字 stays exact",
  "Option 2 (human: 78%, gate: warn(em_dash, hype_words), logic: flagged):\nranked second, with gate violations",
  "Option 3 (human: 50%, gate: warn(soft), logic: flagged):\nsoft gate warning, failed logic check",
  "Option 4 (human: 100%, gate: clean, logic: unchecked):\nlogic check never ran",
];

export const EXPECTED_FORMATTED = FORMATTED_OPTIONS.join("\n\n---\n\n");
