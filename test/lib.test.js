import { describe, it, expect } from "vitest";
import {
  MAX_GRAPHEMES,
  FACET_LINK,
  FACET_MENTION,
  FACET_TAG,
  segmentGraphemes,
  countGraphemes,
  splitText,
  shortenUrlsInText,
  buildShortenedUrlFacets,
  buildByteOffsetMap,
  parseFacets,
  findMentions,
  removeMentions,
  VIA_ATTRIBUTION_FORMS,
  withViaAttribution,
  sharedViaAttribution,
  viaAttributionIn,
  extractFirstUrl,
  calcCoverRect,
  isPublicHttpUrl,
  isWebStoreUrl,
} from "../lib.js";

// Unit tests of the pure functions in lib.js.

// Helper: compute UTF-8 byte length of a string
function utf8ByteLength(str) {
  return new TextEncoder().encode(str).length;
}

// ─── segmentGraphemes ───────────────────────────────────

describe("segmentGraphemes", () => {
  it("segments ASCII text", () => {
    expect(segmentGraphemes("abc")).toEqual(["a", "b", "c"]);
  });

  it("segments emoji as single graphemes", () => {
    const result = segmentGraphemes("👨‍👩‍👧‍👦");
    expect(result).toHaveLength(1);
  });

  it("segments CJK characters", () => {
    expect(segmentGraphemes("日本語")).toEqual(["日", "本", "語"]);
  });

  it("handles empty string", () => {
    expect(segmentGraphemes("")).toEqual([]);
  });

  it("handles combining characters", () => {
    // é = e + combining acute accent (U+0301)
    const result = segmentGraphemes("e\u0301");
    expect(result).toHaveLength(1);
  });
});

// ─── countGraphemes ─────────────────────────────────────

describe("countGraphemes", () => {
  it("counts ASCII characters", () => {
    expect(countGraphemes("hello")).toBe(5);
  });

  it("counts emoji correctly", () => {
    expect(countGraphemes("🎉🎊")).toBe(2);
  });

  it("counts family emoji as one grapheme", () => {
    expect(countGraphemes("👨‍👩‍👧‍👦")).toBe(1);
  });

  it("counts mixed ASCII and CJK", () => {
    expect(countGraphemes("Hello世界")).toBe(7);
  });

  it("returns 0 for empty string", () => {
    expect(countGraphemes("")).toBe(0);
  });

  it("counts flag emoji as one grapheme", () => {
    expect(countGraphemes("🇯🇵")).toBe(1);
  });
});

// ─── splitText ──────────────────────────────────────────

describe("splitText", () => {
  it("returns single chunk for short text", () => {
    const text = "Hello, world!";
    expect(splitText(text)).toEqual([text]);
  });

  it("returns single chunk for exactly MAX_GRAPHEMES", () => {
    const text = "a".repeat(MAX_GRAPHEMES);
    expect(splitText(text)).toEqual([text]);
  });

  it("splits at 301 graphemes", () => {
    const text = "a".repeat(301);
    const chunks = splitText(text);
    expect(chunks.length).toBe(2);
    expect(countGraphemes(chunks[0])).toBeLessThanOrEqual(MAX_GRAPHEMES);
  });

  it("prefers splitting at newline", () => {
    const line1 = "a".repeat(250);
    const line2 = "b".repeat(100);
    const text = line1 + "\n" + line2;
    const chunks = splitText(text);
    expect(chunks[0]).toBe(line1);
    expect(chunks[1]).toBe(line2);
  });

  it("prefers splitting at space over hard cut", () => {
    const words = "word ".repeat(70).trim(); // ~350 chars
    const chunks = splitText(words);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(countGraphemes(chunk)).toBeLessThanOrEqual(MAX_GRAPHEMES);
    }
  });

  it("handles text with only emoji", () => {
    const text = "🎉".repeat(301);
    const chunks = splitText(text);
    expect(chunks.length).toBe(2);
    for (const chunk of chunks) {
      expect(countGraphemes(chunk)).toBeLessThanOrEqual(MAX_GRAPHEMES);
    }
  });

  it("skips leading whitespace in chunks", () => {
    const text = "a".repeat(299) + "  " + "b".repeat(10);
    const chunks = splitText(text);
    expect(chunks.every((c) => !c.startsWith(" "))).toBe(true);
  });

  it("returns empty array for empty string", () => {
    expect(splitText("")).toEqual([""]);
  });

  it("returns original for whitespace-only string (short text, no split)", () => {
    expect(splitText("   ")).toEqual(["   "]);
  });

  it("does not split inside a URL on hard cut", () => {
    const url = "https://example.com/" + "a".repeat(280);
    const text = "See " + url;
    const chunks = splitText(text);
    expect(chunks.length).toBe(2);
    expect(chunks[0]).toBe("See");
    expect(chunks[1]).toBe(url);
  });
});

// ─── shortenUrlsInText ────────────────────────────────

describe("shortenUrlsInText", () => {
  it("does not shorten when text fits within MAX_GRAPHEMES", () => {
    const text = "See https://example.com/path end";
    const { text: result, urlEntries } = shortenUrlsInText(text);
    expect(result).toBe(text);
    expect(urlEntries).toHaveLength(0);
  });

  it("shortens long percent-encoded URL to fit", () => {
    const encoded = "https://music.apple.com/jp/song/%E5%9C%B0%E7%90%83%E7%8C%AB-%E3%82%AD%E3%83%83%E3%82%BA%E3%82%BD%E3%83%B3%E3%82%B0%E3%82%AB%E3%83%90%E3%83%BC-nhk%E6%95%99%E8%82%B2%E3%83%86%E3%83%AC%E3%83%93-e%E3%83%86%E3%83%AC-%E3%81%8A%E3%81%8B%E3%81%82%E3%81%95%E3%82%93%E3%81%A8%E3%81%84%E3%81%A3%E3%81%97%E3%82%87-%E3%82%88%E3%82%8A/1621578208";
    expect(countGraphemes(encoded)).toBeGreaterThan(MAX_GRAPHEMES);
    const { text: result, urlEntries } = shortenUrlsInText(encoded);
    expect(countGraphemes(result)).toBeLessThanOrEqual(MAX_GRAPHEMES);
    expect(result).not.toContain("https://");
    expect(result).toContain("...");
    expect(urlEntries).toHaveLength(1);
    expect(urlEntries[0].original).toBe(encoded);
  });

  it("strips https:// protocol from shortened URLs", () => {
    const url = "https://example.com/" + "a".repeat(290);
    const { text: result } = shortenUrlsInText(url);
    expect(result.startsWith("example.com/")).toBe(true);
  });

  it("preserves surrounding text when shortening", () => {
    const url = "https://example.com/" + "a".repeat(290);
    const text = "Check " + url + " here";
    const { text: result } = shortenUrlsInText(text);
    expect(result.startsWith("Check ")).toBe(true);
    expect(result.endsWith(" here")).toBe(true);
    expect(result).toContain("...");
  });

  it("tracks correct character positions for facet creation", () => {
    const url = "https://example.com/" + "a".repeat(290);
    const { text: result, urlEntries } = shortenUrlsInText(url);
    const entry = urlEntries[0];
    expect(result.slice(entry.charStart, entry.charEnd)).toBe(entry.display);
  });

  it("handles multiple URLs in text exceeding limit", () => {
    const url1 = "https://example.com/" + "a".repeat(150);
    const url2 = "https://example.com/" + "b".repeat(150);
    const text = url1 + " " + url2;
    const { urlEntries } = shortenUrlsInText(text);
    expect(urlEntries).toHaveLength(2);
    expect(urlEntries[0].original).toBe(url1);
    expect(urlEntries[1].original).toBe(url2);
  });
});

// ─── buildShortenedUrlFacets ──────────────────────────

describe("buildShortenedUrlFacets", () => {
  it("returns empty array for no entries", () => {
    expect(buildShortenedUrlFacets("hello", [])).toEqual([]);
  });

  it("creates facets with original URL as URI", () => {
    const originalUrl = "https://example.com/" + "x".repeat(290);
    const { text, urlEntries } = shortenUrlsInText(originalUrl);
    const facets = buildShortenedUrlFacets(text, urlEntries);
    expect(facets).toHaveLength(1);
    expect(facets[0].features[0].$type).toBe(FACET_LINK);
    expect(facets[0].features[0].uri).toBe(originalUrl);
  });

  it("computes correct byte offsets for shortened display", () => {
    const originalUrl = "https://example.com/" + "x".repeat(290);
    const { text, urlEntries } = shortenUrlsInText(originalUrl);
    const facets = buildShortenedUrlFacets(text, urlEntries);
    const encoded = new TextEncoder().encode(text);
    const extracted = new TextDecoder().decode(
      encoded.slice(facets[0].index.byteStart, facets[0].index.byteEnd)
    );
    expect(extracted).toBe(urlEntries[0].display);
  });

  it("matches official Bluesky app format for Apple Music URL", () => {
    const url = "https://music.apple.com/jp/song/%E5%9C%B0%E7%90%83%E7%8C%AB-%E3%82%AD%E3%83%83%E3%82%BA%E3%82%BD%E3%83%B3%E3%82%B0%E3%82%AB%E3%83%90%E3%83%BC-nhk%E6%95%99%E8%82%B2%E3%83%86%E3%83%AC%E3%83%93-e%E3%83%86%E3%83%AC-%E3%81%8A%E3%81%8B%E3%81%82%E3%81%95%E3%82%93%E3%81%A8%E3%81%84%E3%81%A3%E3%81%97%E3%82%87-%E3%82%88%E3%82%8A/1621578208";
    const { text, urlEntries } = shortenUrlsInText(url);
    const facets = buildShortenedUrlFacets(text, urlEntries);

    // text: protocol stripped + truncated with "..."
    expect(text).not.toContain("https://");
    expect(text).toContain("...");
    expect(text.startsWith("music.apple.com/")).toBe(true);
    // facet URI: original percent-encoded URL preserved
    expect(facets[0].features[0].uri).toBe(url);
    // byte offsets cover the display text
    expect(facets[0].index.byteStart).toBe(0);
    expect(facets[0].index.byteEnd).toBe(new TextEncoder().encode(text).length);
  });
});

// ─── buildByteOffsetMap ─────────────────────────────────

describe("buildByteOffsetMap", () => {
  it("maps ASCII correctly (1 byte per char)", () => {
    const map = buildByteOffsetMap("abc");
    expect(map[0]).toBe(0);
    expect(map[1]).toBe(1);
    expect(map[2]).toBe(2);
    expect(map[3]).toBe(3); // end
  });

  it("maps 2-byte characters (Latin extended)", () => {
    // ñ = U+00F1 → 2 bytes in UTF-8
    const map = buildByteOffsetMap("ñ");
    expect(map[0]).toBe(0);
    expect(map[1]).toBe(2); // end
  });

  it("maps 3-byte characters (CJK)", () => {
    // 日 = U+65E5 → 3 bytes in UTF-8
    const map = buildByteOffsetMap("日");
    expect(map[0]).toBe(0);
    expect(map[1]).toBe(3); // end
  });

  it("maps 4-byte characters (emoji via surrogate pair)", () => {
    // 😀 = U+1F600 → 4 bytes in UTF-8, 2 JS char units (surrogate pair)
    const text = "😀";
    expect(text.length).toBe(2); // JS string length
    const map = buildByteOffsetMap(text);
    expect(map[0]).toBe(0);
    expect(map[1]).toBe(0); // second surrogate maps to same byte offset
    expect(map[2]).toBe(4); // end
  });

  it("maps mixed content correctly", () => {
    const text = "a日😀";
    const map = buildByteOffsetMap(text);
    // a: 1 byte (offset 0)
    // 日: 3 bytes (offset 1)
    // 😀: 4 bytes (offset 4), JS chars at index 2 and 3
    expect(map[0]).toBe(0); // 'a'
    expect(map[1]).toBe(1); // '日'
    expect(map[2]).toBe(4); // '😀' first surrogate
    expect(map[3]).toBe(4); // '😀' second surrogate
    expect(map[4]).toBe(8); // end
  });

  it("end offset equals UTF-8 byte length", () => {
    const texts = ["hello", "日本語", "😀🎉", "añ日😀"];
    for (const text of texts) {
      const map = buildByteOffsetMap(text);
      expect(map[text.length]).toBe(utf8ByteLength(text));
    }
  });
});

// ─── parseFacets ────────────────────────────────────────

describe("parseFacets", () => {
  describe("URLs", () => {
    it("detects a simple URL", () => {
      const text = "Check https://example.com for details";
      const facets = parseFacets(text);
      expect(facets).toHaveLength(1);
      expect(facets[0].features[0].$type).toBe(FACET_LINK);
      expect(facets[0].features[0].uri).toBe("https://example.com");
    });

    it("detects http URL", () => {
      const facets = parseFacets("Visit http://example.com");
      expect(facets).toHaveLength(1);
      expect(facets[0].features[0].uri).toBe("http://example.com");
    });

    it("strips trailing punctuation from URL", () => {
      const facets = parseFacets("See https://example.com.");
      expect(facets[0].features[0].uri).toBe("https://example.com");
    });

    it("strips multiple trailing punctuation", () => {
      const facets = parseFacets("Really? https://example.com!!");
      expect(facets[0].features[0].uri).toBe("https://example.com");
    });

    it("preserves URL path and query", () => {
      const url = "https://example.com/path?q=1&r=2#frag";
      const facets = parseFacets(`Link: ${url}`);
      expect(facets[0].features[0].uri).toBe(url);
    });

    it("detects multiple URLs", () => {
      const text = "https://a.com and https://b.com";
      const facets = parseFacets(text);
      expect(facets).toHaveLength(2);
      expect(facets[0].features[0].uri).toBe("https://a.com");
      expect(facets[1].features[0].uri).toBe("https://b.com");
    });

    it("computes correct byte offsets for URL", () => {
      const text = "See https://example.com";
      const facets = parseFacets(text);
      const start = facets[0].index.byteStart;
      const end = facets[0].index.byteEnd;
      expect(start).toBe(4); // "See " = 4 bytes
      expect(end).toBe(4 + utf8ByteLength("https://example.com"));
    });

    it("computes correct byte offsets after CJK text", () => {
      const text = "見て https://example.com";
      const facets = parseFacets(text);
      // 見 (3 bytes) + て (3 bytes) + ' ' (1 byte) = 7 bytes
      expect(facets[0].index.byteStart).toBe(7);
    });
  });

  describe("mentions", () => {
    it("detects a mention at start of text", () => {
      const facets = parseFacets("@alice.bsky.social hello");
      expect(facets).toHaveLength(1);
      expect(facets[0].features[0].$type).toBe(FACET_MENTION);
      expect(facets[0].features[0].did).toBe("alice.bsky.social");
    });

    it("detects a mention after whitespace", () => {
      const facets = parseFacets("Hello @bob.bsky.social!");
      expect(facets).toHaveLength(1);
      expect(facets[0].features[0].did).toBe("bob.bsky.social");
    });

    it("detects multiple mentions", () => {
      const facets = parseFacets("@alice.bsky.social @bob.bsky.social");
      const mentions = facets.filter(
        (f) => f.features[0].$type === FACET_MENTION
      );
      expect(mentions).toHaveLength(2);
    });

    it("detects mention without dot (resolved later by resolveMentionFacets)", () => {
      const facets = parseFacets("@alice hello");
      const mentions = facets.filter(
        (f) => f.features[0].$type === FACET_MENTION
      );
      // parseFacets accepts any @word; invalid handles are dropped during DID resolution
      expect(mentions).toHaveLength(1);
      expect(mentions[0].features[0].did).toBe("alice");
    });

    it("computes correct byte offsets for mention", () => {
      const text = "@alice.bsky.social";
      const facets = parseFacets(text);
      expect(facets[0].index.byteStart).toBe(0);
      expect(facets[0].index.byteEnd).toBe(utf8ByteLength(text));
    });

    it("does not link part of a name that is not a valid handle", () => {
      for (const text of ["see @alice.test_x now", "@foo_bar hi", "@a.-b"]) {
        const mentions = parseFacets(text).filter((f) => f.features[0].$type === FACET_MENTION);
        expect(mentions, text).toEqual([]);
      }
    });

    it("links a handle followed by a trailing dot or by two or more dots", () => {
      for (const [text, mention] of [["thanks @alice.test.", "@alice.test"], ["Hi @real.test...thanks!", "@real.test"]]) {
        const [facet] = parseFacets(text).filter((f) => f.features[0].$type === FACET_MENTION);
        const bytes = new TextEncoder().encode(text);
        expect(new TextDecoder().decode(bytes.slice(facet.index.byteStart, facet.index.byteEnd))).toBe(mention);
      }
    });
  });

  describe("hashtags", () => {
    it("detects a hashtag at start", () => {
      const facets = parseFacets("#bluesky is great");
      expect(facets).toHaveLength(1);
      expect(facets[0].features[0].$type).toBe(FACET_TAG);
      expect(facets[0].features[0].tag).toBe("bluesky");
    });

    it("detects a hashtag after space", () => {
      const facets = parseFacets("Check this #bluesky");
      expect(facets).toHaveLength(1);
      expect(facets[0].features[0].tag).toBe("bluesky");
    });

    it("detects CJK hashtag", () => {
      const facets = parseFacets("#日本語タグ test");
      expect(facets).toHaveLength(1);
      expect(facets[0].features[0].tag).toBe("日本語タグ");
    });

    it("stops hashtag at space", () => {
      const facets = parseFacets("#hello world");
      expect(facets[0].features[0].tag).toBe("hello");
    });

    it("stops hashtag at fullwidth space (U+3000)", () => {
      const facets = parseFacets("#タグ\u3000次");
      expect(facets[0].features[0].tag).toBe("タグ");
    });

    it("detects multiple hashtags", () => {
      const facets = parseFacets("#one #two #three");
      const tags = facets.filter((f) => f.features[0].$type === FACET_TAG);
      expect(tags).toHaveLength(3);
    });

    it("computes correct byte offsets for CJK hashtag", () => {
      const text = "#日本";
      const facets = parseFacets(text);
      expect(facets[0].index.byteStart).toBe(0);
      // # (1 byte) + 日 (3 bytes) + 本 (3 bytes) = 7 bytes
      expect(facets[0].index.byteEnd).toBe(7);
    });
  });

  describe("mixed content", () => {
    it("detects URL, mention, and hashtag in same text", () => {
      const text = "@alice.bsky.social check https://example.com #cool";
      const facets = parseFacets(text);
      const types = facets.map((f) => f.features[0].$type).sort();
      expect(types).toEqual(
        [FACET_LINK, FACET_MENTION, FACET_TAG].sort()
      );
    });

    it("returns empty array for text with no facets", () => {
      expect(parseFacets("Just plain text")).toEqual([]);
    });

    it("returns empty array for empty text", () => {
      expect(parseFacets("")).toEqual([]);
    });

    it("handles emoji in text before facets", () => {
      const text = "🎉🎊 https://example.com";
      const facets = parseFacets(text);
      expect(facets).toHaveLength(1);
      // 🎉 (4 bytes) + 🎊 (4 bytes) + ' ' (1 byte) = 9 bytes
      expect(facets[0].index.byteStart).toBe(9);
    });

    it("handles URL at end of text without trailing space", () => {
      const facets = parseFacets("Visit https://example.com");
      expect(facets).toHaveLength(1);
      expect(facets[0].features[0].uri).toBe("https://example.com");
    });
  });

  describe("byte offset correctness", () => {
    it("extracted substring matches facet text for URL", () => {
      const text = "日本語 https://example.com テスト";
      const facets = parseFacets(text);
      const url = facets.find((f) => f.features[0].$type === FACET_LINK);
      const encoded = new TextEncoder().encode(text);
      const extracted = new TextDecoder().decode(
        encoded.slice(url.index.byteStart, url.index.byteEnd)
      );
      expect(extracted).toBe("https://example.com");
    });

    it("extracted substring matches facet text for mention", () => {
      const text = "日本語 @alice.bsky.social テスト";
      const facets = parseFacets(text);
      const mention = facets.find(
        (f) => f.features[0].$type === FACET_MENTION
      );
      const encoded = new TextEncoder().encode(text);
      const extracted = new TextDecoder().decode(
        encoded.slice(mention.index.byteStart, mention.index.byteEnd)
      );
      expect(extracted).toBe("@alice.bsky.social");
    });

    it("extracted substring matches facet text for hashtag", () => {
      const text = "😀 #ブルースカイ end";
      const facets = parseFacets(text);
      const tag = facets.find((f) => f.features[0].$type === FACET_TAG);
      const encoded = new TextEncoder().encode(text);
      const extracted = new TextDecoder().decode(
        encoded.slice(tag.index.byteStart, tag.index.byteEnd)
      );
      expect(extracted).toBe("#ブルースカイ");
    });
  });
});

describe("findMentions", () => {
  it("returns the handle and the index range of each mention", () => {
    const text = "hi @alice.test and @bob";
    const found = findMentions(text);
    expect(found.map((m) => m.handle)).toEqual(["alice.test", "bob"]);
    expect(found.map((m) => text.slice(m.start, m.end))).toEqual(["@alice.test", "@bob"]);
  });

  it("ignores an @ that does not follow whitespace or the start", () => {
    expect(findMentions("mail me at a@b.com")).toEqual([]);
  });

  it("finds an X username with underscores whole", () => {
    expect(findMentions("@foo_bar @_foobar @foobar_").map((m) => m.handle)).toEqual(["foo_bar", "_foobar", "foobar_"]);
  });

  it("finds a handle followed by an underscore whole", () => {
    expect(findMentions("see @alice.test_x now").map((m) => m.handle)).toEqual(["alice.test_x"]);
  });

  it("ends the mention before two or more dots in a row", () => {
    const text = "Hi @real.test...thanks! @a--b.test";
    expect(findMentions(text).map((m) => text.slice(m.start, m.end))).toEqual(["@real.test", "@a--b.test"]);
  });

  it("leaves a trailing dot or hyphen out of the mention", () => {
    const text = "thanks @alice.test. and @bob-";
    expect(findMentions(text).map((m) => text.slice(m.start, m.end))).toEqual(["@alice.test", "@bob"]);
  });

  it("finds the same valid handles as parseFacets", () => {
    const text = "@a.test x @b.test\n@c";
    const facets = parseFacets(text).filter((f) => f.features[0].$type === FACET_MENTION);
    expect(findMentions(text).map((m) => m.handle)).toEqual(facets.map((f) => f.features[0].did));
  });
});

describe("removeMentions", () => {
  const remove = (text, handles) =>
    removeMentions(text, findMentions(text).filter((m) => handles.includes(m.handle)));

  it("removes a mention in the middle with one of its spaces", () => {
    expect(remove("hello @ghost world", ["ghost"])).toBe("hello world");
  });

  it("removes a mention at the start with the spaces after it", () => {
    expect(remove("@ghost  hello", ["ghost"])).toBe("hello");
  });

  it("removes a mention at the end with the spaces before it", () => {
    expect(remove("hello @ghost", ["ghost"])).toBe("hello");
  });

  it("keeps the line structure when a mention is alone on a line", () => {
    expect(remove("hello\n@ghost\nworld", ["ghost"])).toBe("hello\n\nworld");
  });

  it("removes only the given mentions", () => {
    expect(remove("@ghost hi @alice.test @ghost2", ["ghost", "ghost2"])).toBe("hi @alice.test");
  });

  it("removes an X username with underscores whole", () => {
    expect(remove("hello @foo_bar world", ["foo_bar"])).toBe("hello world");
    expect(remove("hello @foobar_ world", ["foobar_"])).toBe("hello world");
  });

  it("removes adjacent mentions", () => {
    expect(remove("@a @b hi", ["a", "b"])).toBe("hi");
  });

  it("leaves text without the given mentions unchanged", () => {
    expect(remove("hello @alice.test", [])).toBe("hello @alice.test");
  });

  it("leaves an empty string when the text is only the mention", () => {
    expect(remove("@ghost", ["ghost"])).toBe("");
  });
});

describe("withViaAttribution", () => {
  const SHARED = "Title https://youtu.be/abc";
  const remove = (text, handles) =>
    removeMentions(
      text,
      findMentions(text)
        .filter((m) => handles.includes(m.handle))
        .map((m) => withViaAttribution(text, m)),
    );

  it("lists [before, after] pairs of strings without @", () => {
    expect(VIA_ATTRIBUTION_FORMS.length).toBeGreaterThan(0);
    for (const form of VIA_ATTRIBUTION_FORMS) {
      expect(form).toHaveLength(2);
      for (const words of form) {
        expect(typeof words).toBe("string");
        expect(words).not.toContain("@");
      }
      expect(form.join("")).not.toBe("");
    }
  });

  it("removes every form with its mention at the end of a shared post", () => {
    for (const [prefix, suffix] of VIA_ATTRIBUTION_FORMS) {
      expect(remove(`${SHARED} ${prefix}@YouTube${suffix}`, ["YouTube"])).toBe(SHARED);
    }
  });

  it("removes the English and Japanese forms", () => {
    expect(remove(`${SHARED} via @YouTube`, ["YouTube"])).toBe(SHARED);
    expect(remove(`${SHARED} @YouTubeより`, ["YouTube"])).toBe(SHARED);
    expect(remove(`${SHARED} @YouTubeさん経由`, ["YouTube"])).toBe(SHARED);
  });

  it("removes the form after hashtags and before trailing whitespace", () => {
    expect(remove(`${SHARED} #music via @YouTube`, ["YouTube"])).toBe(`${SHARED} #music`);
    expect(remove(`${SHARED} via @YouTube  \n`, ["YouTube"])).toBe(`${SHARED}\n`);
  });

  it("removes a form that is the whole text", () => {
    expect(remove("via @YouTube", ["YouTube"])).toBe("");
  });

  it("removes only the mention when the form is not at the end", () => {
    expect(remove(`via @YouTube ${SHARED}`, ["YouTube"])).toBe(`via ${SHARED}`);
    expect(remove(`${SHARED} @YouTubeより、見てね`, ["YouTube"])).toBe(`${SHARED} より、見てね`);
  });

  it("removes only the mention when the words around it differ from every form", () => {
    expect(remove(`${SHARED} @YouTubeよりも`, ["YouTube"])).toBe(`${SHARED} よりも`);
    expect(remove(`${SHARED} thanks @YouTube`, ["YouTube"])).toBe(`${SHARED} thanks`);
    expect(remove(`${SHARED} Via @YouTube`, ["YouTube"])).toBe(`${SHARED} Via`);
  });

  it("removes only the mention when the words before it end a longer word", () => {
    expect(remove(`${SHARED} obvia @YouTube`, ["YouTube"])).toBe(`${SHARED} obvia`);
  });

  it("returns the range of the mention when no form matches", () => {
    const text = "hello @ghost";
    const [mention] = findMentions(text);
    expect(withViaAttribution(text, mention)).toEqual({ start: mention.start, end: mention.end });
  });
});

describe("sharedViaAttribution / viaAttributionIn", () => {
  const SHARED = "Title https://youtu.be/abc";
  const range = (text) => {
    const r = sharedViaAttribution(text, findMentions(text).at(-1));
    return r && text.slice(r.start, r.end);
  };

  it("finds a form right after a URL or a hashtag", () => {
    expect(range(`${SHARED} via @YouTube`)).toBe("via @YouTube");
    expect(range(`${SHARED} #music #live @YouTubeより`)).toBe("@YouTubeより");
  });

  it("finds no form after a word that is not a URL or a hashtag", () => {
    expect(range("Contact us via @desk")).toBeNull();
    expect(range("Ảnh chụp hôm qua @desk")).toBeNull();
    expect(range(`${SHARED} yesterday qua @desk`)).toBeNull();
    expect(range("via @desk")).toBeNull();
  });

  it("takes a link or a hashtag only where parseFacets ends one", () => {
    const before = ["##", "#", "https://[HOST]", "HTTPS://example.org", "https://example.org.", "#a#b", "https://example.org", "#music", "#音楽", "x https://example.org/a?b=c"];
    for (const words of before) {
      const facets = parseFacets(words).filter((f) => f.features[0].$type !== FACET_MENTION);
      const linkOrTagAtEnd = facets.some((f) => f.index.byteEnd === utf8ByteLength(words));
      expect([words, range(`${words} via @desk`) !== null]).toEqual([words, linkOrTagAtEnd]);
    }
    expect(range("## via @desk")).toBeNull();
    expect(range("https://[HOST] via @desk")).toBeNull();
    expect(range("HTTPS://example.org via @desk")).toBeNull();
    expect(range("#音楽 via @desk")).toBe("via @desk");
  });

  it("finds no form when the mention has none", () => {
    expect(range(`${SHARED} @YouTube`)).toBeNull();
  });

  it("gives the account and the words of the form at the end of a text", () => {
    expect(viaAttributionIn(`${SHARED} via @YouTube`)).toEqual({ account: "YouTube", phrase: "via @YouTube" });
    expect(viaAttributionIn(`${SHARED} @YouTubeさん経由`)).toEqual({ account: "YouTube", phrase: "@YouTubeさん経由" });
    expect(viaAttributionIn(`via @YouTube ${SHARED}`)).toBeNull();
    expect(viaAttributionIn("Ảnh chụp hôm qua @desk")).toBeNull();
    expect(viaAttributionIn(SHARED)).toBeNull();
  });
});

// ─── calcCoverRect ──────────────────────────────────────

describe("calcCoverRect", () => {
  describe("landscape image in landscape container (same ratio)", () => {
    it("returns full image when aspect ratios match", () => {
      // nw:nh = dw:dh = 2:1 — no crop needed
      const r = calcCoverRect(1000, 500, 500, 250, "50% 50%");
      expect(r.sx).toBe(0);
      expect(r.sy).toBe(0);
      expect(r.sw).toBe(1000);
      expect(r.sh).toBe(500);
    });
  });

  describe("portrait image in landscape container (letterbox avoidance)", () => {
    it("crops height to fill wide container", () => {
      // nw=480, nh=1080, dw=516, dh=215 — wide container needs horizontal fill
      const r = calcCoverRect(480, 1080, 516, 215, "50% 50%");
      expect(r.sw).toBe(480); // full width used
      expect(r.sh).toBeGreaterThan(0);
      expect(r.sh).toBeLessThan(1080);
      expect(r.sx).toBe(0);
      expect(r.sy).toBeGreaterThan(0); // cropped from top
    });
  });

  describe("landscape image in portrait container", () => {
    it("crops width to fill tall container", () => {
      // nw=1080, nh=480, dw=215, dh=516
      const r = calcCoverRect(1080, 480, 215, 516, "50% 50%");
      expect(r.sh).toBe(480); // full height used
      expect(r.sw).toBeGreaterThan(0);
      expect(r.sw).toBeLessThan(1080);
      expect(r.sy).toBe(0);
      expect(r.sx).toBeGreaterThan(0); // cropped from left
    });
  });

  describe("objectPosition", () => {
    it("0% 0% anchors to top-left", () => {
      const r = calcCoverRect(1000, 500, 200, 200, "0% 0%");
      expect(r.sx).toBe(0);
      expect(r.sy).toBe(0);
    });

    it("100% 100% anchors to bottom-right", () => {
      const { sx, sy, sw, sh } = calcCoverRect(1000, 500, 200, 200, "100% 100%");
      expect(sx).toBe(1000 - sw);
      expect(sy).toBe(500 - sh);
    });

    it("50% 50% centers the crop", () => {
      const { sx, sy, sw, sh } = calcCoverRect(1000, 500, 200, 200, "50% 50%");
      expect(sx).toBe(Math.round((1000 - sw) * 0.5));
      expect(sy).toBe(Math.round((500 - sh) * 0.5));
    });

    it("non-percentage keyword falls back to 50%", () => {
      const centered = calcCoverRect(1000, 500, 200, 200, "50% 50%");
      const keyword = calcCoverRect(1000, 500, 200, 200, "center center");
      expect(keyword.sx).toBe(centered.sx);
      expect(keyword.sy).toBe(centered.sy);
    });

    it("single percentage value applies to both axes", () => {
      const r = calcCoverRect(1000, 500, 200, 200, "0%");
      expect(r.sx).toBe(0);
      expect(r.sy).toBe(0);
    });
  });

  describe("AT Protocol constraint: sw and sh must be >= 1", () => {
    it("clamps sw to 1 for extreme aspect ratio (1xN image in wide container)", () => {
      // nw=1, nh=4097, dw=800, dh=1 — downscale would give sw < 1
      const r = calcCoverRect(1, 4097, 800, 1, "50% 50%");
      expect(r.sw).toBeGreaterThanOrEqual(1);
      expect(r.sh).toBeGreaterThanOrEqual(1);
    });

    it("clamps sh to 1 for extreme aspect ratio (Nx1 image in tall container)", () => {
      const r = calcCoverRect(4097, 1, 1, 800, "50% 50%");
      expect(r.sw).toBeGreaterThanOrEqual(1);
      expect(r.sh).toBeGreaterThanOrEqual(1);
    });

    it("never returns negative sx or sy", () => {
      const r = calcCoverRect(100, 100, 100, 100, "150% 150%");
      expect(r.sx).toBeGreaterThanOrEqual(0);
      expect(r.sy).toBeGreaterThanOrEqual(0);
    });
  });

  describe("aspect ratio preservation", () => {
    it("output sw/sh ratio matches container dw/dh ratio", () => {
      // container is 2:1, sw/sh should also be approximately 2:1
      const r = calcCoverRect(1153, 480, 516, 215, "50% 50%");
      const containerRatio = 516 / 215;
      const cropRatio = r.sw / r.sh;
      expect(Math.abs(cropRatio - containerRatio)).toBeLessThan(0.01);
    });
  });
});

// ─── extractFirstUrl ──────────────────────────────────

describe("extractFirstUrl", () => {
  it("extracts a simple URL", () => {
    expect(extractFirstUrl("Check https://example.com for details")).toBe("https://example.com");
  });

  it("extracts YouTube watch URL", () => {
    expect(extractFirstUrl("Check this https://www.youtube.com/watch?v=dQw4w9WgXcQ"))
      .toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  });

  it("extracts youtu.be short URL", () => {
    expect(extractFirstUrl("Watch https://youtu.be/dQw4w9WgXcQ"))
      .toBe("https://youtu.be/dQw4w9WgXcQ");
  });

  it("extracts URL with path and query", () => {
    expect(extractFirstUrl("See https://example.com/page?q=1&r=2"))
      .toBe("https://example.com/page?q=1&r=2");
  });

  it("extracts YouTube playlist URL", () => {
    expect(extractFirstUrl("Check https://www.youtube.com/playlist?list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf"))
      .toBe("https://www.youtube.com/playlist?list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf");
  });

  it("extracts YouTube channel URL", () => {
    expect(extractFirstUrl("https://www.youtube.com/@RickAstleyYT"))
      .toBe("https://www.youtube.com/@RickAstleyYT");
  });

  it("returns null for text without URL", () => {
    expect(extractFirstUrl("Hello world")).toBeNull();
  });

  it("returns null for empty string", () => {
    expect(extractFirstUrl("")).toBeNull();
  });

  it("extracts only the first URL from multiple", () => {
    expect(extractFirstUrl("https://a.com and https://b.com"))
      .toBe("https://a.com");
  });

  it("strips trailing period", () => {
    expect(extractFirstUrl("Visit https://example.com."))
      .toBe("https://example.com");
  });

  it("strips trailing punctuation", () => {
    expect(extractFirstUrl("Wow https://example.com!!"))
      .toBe("https://example.com");
  });

  it("strips trailing parenthesis", () => {
    expect(extractFirstUrl("(https://example.com)"))
      .toBe("https://example.com");
  });

  it("extracts http URL", () => {
    expect(extractFirstUrl("http://example.com"))
      .toBe("http://example.com");
  });

  it("does not match angle-bracketed URLs (excluded by regex)", () => {
    // The regex stops at > so the URL should still be extracted but < stops it
    expect(extractFirstUrl("Visit <https://example.com> please"))
      .toBe("https://example.com");
  });
});

// ─── isPublicHttpUrl ──────────────────────────────────

describe("isPublicHttpUrl", () => {
  it.each([
    "https://example.com/page",
    "http://example.com/",
    "https://sub.example.co.jp/a.png",
    "https://8.8.8.8/",
    "http://1.0.0.0/",
    "http://9.255.255.255/",
    "http://11.0.0.0/",
    "http://100.63.255.255/",
    "http://100.128.0.0/",
    "http://126.255.255.255/",
    "http://128.0.0.0/",
    "http://169.253.255.255/",
    "http://169.255.0.0/",
    "http://172.15.255.255/",
    "http://172.32.0.0/",
    "http://192.167.255.255/",
    "http://192.169.0.0/",
    "http://[2001:4860:4860::8888]/",
    "http://[fe7f::1]/",
    "http://[fbff::1]/",
    "http://[::ffff:8.8.8.8]/",
  ])("accepts %s", (url) => {
    expect(isPublicHttpUrl(url)).toBe(true);
  });

  it.each([
    // unspecified, private, shared (CGNAT), loopback, link-local IPv4, at both ends of each range
    "http://0.0.0.0/",
    "http://0.255.255.255/",
    "http://10.0.0.0/",
    "http://10.255.255.255/",
    "http://100.64.0.0/",
    "http://100.127.255.255/",
    "http://127.0.0.1/",
    "http://127.255.255.255/",
    "http://169.254.0.0/",
    "http://169.254.255.255/",
    "http://172.16.0.0/",
    "http://172.31.255.255/",
    "http://192.168.0.0/",
    "http://192.168.255.255:8080/a.jpg",
    // IPv4 spellings the URL parser turns into 127.0.0.1
    "http://2130706433/",
    "http://0x7f.1/",
    "http://127.1/",
    "http://127.0.0.1./",
    // IPv6 loopback, unspecified, link-local, site-local, unique-local, IPv4-mapped and IPv4-compatible
    "http://[::1]/",
    "http://[::]/",
    "http://[fe80::1]/",
    "http://[febf::1]/",
    "http://[fec0::1]/",
    "http://[fc00::1]/",
    "http://[fdff::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:192.168.1.1]/",
    "http://[::127.0.0.1]/",
    // names for this machine or the local network
    "http://localhost/",
    "http://LOCALHOST:3000/",
    "http://localhost./",
    "http://app.localhost/",
    "http://printer.local/",
    "http://intranet/",
  ])("rejects %s", (url) => {
    expect(isPublicHttpUrl(url)).toBe(false);
  });

  it.each([
    "ftp://example.com/",
    "file:///etc/hosts",
    "data:image/png;base64,AAAA",
    "javascript:void(0)",
    "chrome-extension://abc/page.html",
    "not a url",
    "",
  ])("rejects non-http(s) or unparsable %s", (url) => {
    expect(isPublicHttpUrl(url)).toBe(false);
  });
});

// ─── isWebStoreUrl ────────────────────────────────────

describe("isWebStoreUrl", () => {
  it.each([
    "https://chromewebstore.google.com/detail/abcdefghijklmnopabcdefghijklmnop?utm_source=item-share-x",
    "https://chromewebstore.google.com/",
    "https://CHROMEWEBSTORE.Google.com/",
    "https://chromewebstore.google.com:8443/",
    "https://sub.chromewebstore.google.com/",
    "https://chrome.google.com/webstore/detail/abcdefghijklmnopabcdefghijklmnop",
    "https://chrome.google.com/",
    "https://sub.chrome.google.com/",
  ])("matches %s", (url) => {
    expect(isWebStoreUrl(url)).toBe(true);
  });

  it.each([
    "http://chromewebstore.google.com/",
    "http://chrome.google.com/webstore",
    "https://chromewebstore.google.com./",
    "https://www.google.com/",
    "https://google.com/",
    "https://notchromewebstore.google.com/",
    "https://chromewebstore.google.com.example/",
    "https://example.com/chromewebstore.google.com/",
    "not a url",
    "",
  ])("does not match %s", (url) => {
    expect(isWebStoreUrl(url)).toBe(false);
  });
});
