export function videoHashtags(title: string) {
  return [
    ...new Set(
      Array.from(
        title
          .normalize('NFC')
          .matchAll(/#([\p{L}\p{N}_][\p{L}\p{N}\p{M}_]*)/gu),
        (match) => match[1].toLowerCase(),
      ),
    ),
  ].map((name) => ({ name }));
}
