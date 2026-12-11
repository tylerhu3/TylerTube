import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isExplicitEnglishLangCode,
  isLikelyEnglishText,
  isLikelyEnglishVideo,
  filterEnglishVideos,
  hasNonLatinScript,
  parseEnglishOnlyParam
} from "../server/youtube-language.js";
import { fetchVideosDetails } from "../server/youtube-feed.js";

test("isExplicitEnglishLangCode handles English, non-English, and neutral codes", () => {
  assert.equal(isExplicitEnglishLangCode("en"), true);
  assert.equal(isExplicitEnglishLangCode("en-US"), true);
  assert.equal(isExplicitEnglishLangCode("en_GB"), true);
  assert.equal(isExplicitEnglishLangCode("es"), false);
  assert.equal(isExplicitEnglishLangCode("hi"), false);
  assert.equal(isExplicitEnglishLangCode("ja"), false);
  assert.equal(isExplicitEnglishLangCode("pt-BR"), false);
  assert.equal(isExplicitEnglishLangCode("zxx"), null);
  assert.equal(isExplicitEnglishLangCode("und"), null);
  assert.equal(isExplicitEnglishLangCode(""), null);
});

test("isLikelyEnglishText keeps real English titles including loanwords and technical names", () => {
  const englishTitles = [
    "Why Are We Obsessed With Replicating Ourselves? | Ghost in the Shell",
    "Tokyo Night Market Street Food 4K",
    "Japanese Ramen Chef Handmade Noodles (ラーメン)",
    "Café Jazz Ambience in Paris — Rainy Night",
    "Pokémon Speedrun World Record History",
    "DJI Mini 5 Pro Flight Test",
    "4K Swiss Alps Scenic Train Journey",
    "Custom Mechanical Keyboard Build & Sound Test #shorts",
    "Stand Up Comedy Crowd Work Highlights",
    "How Rocket Engines Actually Work"
  ];

  for (const title of englishTitles) {
    assert.equal(isLikelyEnglishText(title), true, `expected English for: ${title}`);
  }
});

test("isLikelyEnglishText rejects non-Latin scripts even when padded with English hashtags", () => {
  const nonLatinTitles = [
    "क्या बात है 😂 #shorts #viral #trending #comedy #funny",
    "東京のラーメン屋で食べてみた #shorts #food",
    "Топ 10 смешных моментов с котами #shorts #viral",
    "مقلب مضحك جدا 😂 #shorts",
    "한국 길거리 음식 먹방 #shorts #mukbang",
    "อาหารข้างทางกรุงเทพ #shorts"
  ];

  for (const title of nonLatinTitles) {
    assert.equal(isLikelyEnglishText(title), false, `expected non-English for: ${title}`);
  }
});

test("isLikelyEnglishText rejects Latin-script non-English titles and explicit dub/sub tags", () => {
  const nonEnglishLatinTitles = [
    "¿Por qué los aviones no vuelan sobre el Tíbet?",
    "Como hacer la mejor pizza en casa #shorts",
    "Você não vai acreditar no que aconteceu! #shorts",
    "Incroyable recette de ramen japonais #shorts",
    "Unglaublich! Wie funktioniert ein Raketentriebwerk?",
    "Kya baat hai bhai 😂 #shorts #funny",
    "Cara masak mie goreng paling enak banget #shorts",
    "Cách làm bánh mì siêu ngon tại nhà #shorts",
    "How to Make Pizza (Hindi Dubbed)",
    "Best Comedy Clips En Español",
    "Movie Recap Dublado PT-BR"
  ];

  for (const title of nonEnglishLatinTitles) {
    assert.equal(isLikelyEnglishText(title), false, `expected non-English for: ${title}`);
  }
});

test("isLikelyEnglishVideo respects explicit YouTube language metadata and author script", () => {
  assert.equal(
    isLikelyEnglishVideo({
      id: "aaaaaaaaaaa",
      title: "2026 Tesla Cybertruck Review",
      author: "Auto Channel",
      defaultAudioLanguage: "en-US"
    }),
    true
  );

  assert.equal(
    isLikelyEnglishVideo({
      id: "bbbbbbbbbbb",
      title: "2026 Tesla Cybertruck Review",
      author: "Auto Channel",
      defaultAudioLanguage: "es-419"
    }),
    false
  );

  // Neutral zxx audio falls back to title check
  assert.equal(
    isLikelyEnglishVideo({
      id: "ccccccccccc",
      title: "4K Rainy Night Walk in Tokyo",
      author: "Walks 4K",
      defaultAudioLanguage: "zxx"
    }),
    true
  );

  // Ambiguous short title from non-Latin channel is filtered out
  assert.equal(
    isLikelyEnglishVideo({
      id: "ddddddddddd",
      title: "OMG 😂 #shorts",
      author: "猫チャンネル"
    }),
    false
  );
});

test("filterEnglishVideos, hasNonLatinScript, and parseEnglishOnlyParam work as expected", () => {
  const mixed = [
    { id: "11111111111", title: "How Jet Engines Work", author: "Real Engineering" },
    { id: "22222222222", title: "क्या बात है 😂 #shorts", author: "Hindi Clips" },
    { id: "33333333333", title: "Como hacer pizza casera", author: "Cocina" },
    { id: "44444444444", title: "Satisfying Woodworking Joinery", author: "Craft Studio" }
  ];

  const filtered = filterEnglishVideos(mixed);
  assert.deepEqual(
    filtered.map((v) => v.id),
    ["11111111111", "44444444444"]
  );

  assert.equal(hasNonLatinScript("東京 ラーメン"), true);
  assert.equal(hasNonLatinScript("Tokyo Ramen"), false);

  assert.equal(parseEnglishOnlyParam(new URLSearchParams("lang=en")), true);
  assert.equal(parseEnglishOnlyParam(new URLSearchParams("lang=en-US")), true);
  assert.equal(parseEnglishOnlyParam(new URLSearchParams("englishOnly=1")), true);
  assert.equal(parseEnglishOnlyParam(new URLSearchParams("englishOnly=true")), true);
  assert.equal(parseEnglishOnlyParam(new URLSearchParams("lang=all")), false);
  assert.equal(parseEnglishOnlyParam(new URLSearchParams("")), false);
});

test("fetchVideosDetails requests snippet and parses defaultLanguage/defaultAudioLanguage", async () => {
  let requestedUrl = "";
  const fakeFetch = async (url) => {
    requestedUrl = url;
    return {
      ok: true,
      async json() {
        return {
          items: [
            {
              id: "vid11111111",
              snippet: { defaultLanguage: "en", defaultAudioLanguage: "en-US" },
              contentDetails: { duration: "PT5M10S" },
              statistics: { viewCount: "12345" }
            },
            {
              id: "vid22222222",
              snippet: { defaultLanguage: "es", defaultAudioLanguage: "es-419" },
              contentDetails: { duration: "PT45S" },
              statistics: { viewCount: "999" }
            }
          ]
        };
      }
    };
  };

  const map = await fetchVideosDetails("fake-token", ["vid11111111", "vid22222222"], {
    fetchFn: fakeFetch
  });
  assert.ok(requestedUrl.includes("part=snippet,contentDetails,statistics"));
  assert.equal(map.get("vid11111111").defaultAudioLanguage, "en-US");
  assert.equal(map.get("vid11111111").duration, 310);
  assert.equal(map.get("vid22222222").defaultAudioLanguage, "es-419");
  assert.equal(map.get("vid22222222").defaultLanguage, "es");
});
