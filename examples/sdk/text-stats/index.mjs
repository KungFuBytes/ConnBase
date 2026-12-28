export function run({ text }) {
  const counts = new Map()
  for (const word of text.trim().split(/\s+/u)) {
    if (word) counts.set(word, (counts.get(word) ?? 0) + 1)
  }
  return { type: "table", columns: ["词", "次数"], rows: [...counts] }
}
