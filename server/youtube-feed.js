// YouTube Feed Engine: fetches subscriptions, uploads, and liked videos using YouTube Data API v3.
import { filterEnglishVideos, isLikelyEnglishText } from "./youtube-language.js";

const feedCache = new Map();
const FEED_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

export function clearFeedCaches() {
  feedCache.clear();
}

function getCached(key) {
  const item = feedCache.get(key);
  if (item && Date.now() - item.timestamp < FEED_CACHE_TTL_MS) {
    return item.data;
  }
  return null;
}

function setCached(key, data) {
  feedCache.set(key, { timestamp: Date.now(), data });
}

export async function fetchUserSubscriptions(accessToken, maxResults = 50) {
  const url = `https://www.googleapis.com/youtube/v3/subscriptions?part=snippet&mine=true&maxResults=${maxResults}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`YouTube API subscriptions request failed (${res.status}): ${errText}`);
  }

  const data = await res.json();
  return (data.items || []).map((item) => ({
    channelId: item.snippet.resourceId.channelId,
    title: item.snippet.title,
    thumbnail: item.snippet.thumbnails?.default?.url || ""
  }));
}

export async function fetchChannelsUploadPlaylistIds(accessToken, channelIds) {
  if (!channelIds || channelIds.length === 0) return new Map();

  // YouTube channels API allows up to 50 IDs per call (costs only 1 quota unit)
  const slicedIds = channelIds.slice(0, 50);
  const url = `https://www.googleapis.com/youtube/v3/channels?part=contentDetails&id=${slicedIds.join(",")}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`YouTube API channels request failed (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const map = new Map();
  for (const item of data.items || []) {
    const uploadsId = item.contentDetails?.relatedPlaylists?.uploads;
    if (uploadsId) {
      map.set(item.id, uploadsId);
    }
  }
  return map;
}

export async function fetchPlaylistRecentVideos(accessToken, playlistId, maxResults = 4) {
  const url = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&playlistId=${playlistId}&maxResults=${maxResults}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });

  if (!res.ok) {
    return [];
  }

  const data = await res.json();
  return (data.items || [])
    .map((item) => {
      const videoId = item.snippet?.resourceId?.videoId;
      if (!videoId) return null;
      const thumbs = item.snippet.thumbnails || {};
      const bestThumb =
        thumbs.maxres?.url ||
        thumbs.high?.url ||
        thumbs.medium?.url ||
        thumbs.default?.url ||
        `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

      return {
        id: videoId,
        title: item.snippet.title || "Untitled",
        author: item.snippet.channelTitle || "YouTube Channel",
        channelId: item.snippet.channelId,
        publishedAt: item.snippet.publishedAt || "",
        thumbnail: bestThumb
      };
    })
    .filter(Boolean);
}

export async function fetchUserSubscriptionsFeed(
  accessToken,
  {
    userId = "user",
    limit = 36,
    forceRefresh = false,
    shuffle = false,
    excludeIds = [],
    englishOnly = false,
    rng = Math.random
  } = {}
) {
  const cacheKey = `feed:${userId}`;
  const excludeSet = new Set(
    (Array.isArray(excludeIds) ? excludeIds : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean)
  );

  let baseResult = !forceRefresh ? getCached(cacheKey) : null;

  if (!baseResult) {
    // 1. Fetch channels the user is subscribed to
    const subs = await fetchUserSubscriptions(accessToken, 50);
    if (subs.length === 0) {
      const emptyResult = { items: [], subscriptionsCount: 0, seedCreators: [] };
      setCached(cacheKey, emptyResult);
      return emptyResult;
    }

    // Rotate channel sampling when refreshing or shuffling so all subscriptions get coverage
    const rotatedSubs = forceRefresh || shuffle ? shuffleItems(subs, rng) : subs;
    const channelIds = rotatedSubs.map((s) => s.channelId);
    // 2. Fetch upload playlist IDs
    const uploadsMap = await fetchChannelsUploadPlaylistIds(accessToken, channelIds);

    // 3. Query up to 16 subscribed channels for latest uploads (1 quota unit per playlist call)
    const uploadPlaylists = [];
    for (const chId of channelIds) {
      const upId = uploadsMap.get(chId);
      if (upId && uploadPlaylists.length < 16) {
        uploadPlaylists.push(upId);
      }
    }

    // Fetch playlist items concurrently
    const nestedResults = await Promise.all(
      uploadPlaylists.map((plId) => fetchPlaylistRecentVideos(accessToken, plId, 4))
    );

    const byId = new Map();
    for (const video of nestedResults.flat()) {
      if (video?.id && !byId.has(video.id)) {
        byId.set(video.id, video);
      }
    }
    const allVideos = Array.from(byId.values());

    // Sort reverse chronological
    allVideos.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());

    // Enrich top 50 candidates with duration and viewCount (1 quota unit)
    const detailsMap = await fetchVideosDetails(
      accessToken,
      allVideos.slice(0, 50).map((v) => v.id)
    ).catch(() => new Map());

    const enriched = allVideos.map((video) => {
      const details = detailsMap.get(video.id);
      return {
        ...video,
        duration: details?.duration ?? video.duration ?? 0,
        viewCount: details?.viewCount ?? video.viewCount ?? 0,
        defaultLanguage: details?.defaultLanguage || video.defaultLanguage || "",
        defaultAudioLanguage: details?.defaultAudioLanguage || video.defaultAudioLanguage || "",
        feedSource: "subscription"
      };
    });

    baseResult = {
      items: enriched,
      subscriptionsCount: subs.length,
      seedCreators: rotatedSubs.slice(0, 16).map((s) => s.title).filter(Boolean)
    };
    setCached(cacheKey, baseResult);
  }

  let ordered = englishOnly ? filterEnglishVideos(baseResult.items) : [...baseResult.items];
  if (shuffle || excludeSet.size > 0) {
    const deprioritized = deprioritizeExcluded(ordered, excludeSet);
    const freshCount = deprioritized.filter((item) => !excludeSet.has(item.id)).length;
    const freshSlice = shuffle ? shuffleItems(deprioritized.slice(0, freshCount), rng) : deprioritized.slice(0, freshCount);
    const seenSlice = shuffle ? shuffleItems(deprioritized.slice(freshCount), rng) : deprioritized.slice(freshCount);
    ordered = [...freshSlice, ...seenSlice];
  }

  return {
    ...baseResult,
    seedCreators: englishOnly
      ? baseResult.seedCreators.filter((c) => isLikelyEnglishText(c))
      : baseResult.seedCreators,
    items: ordered.slice(0, limit)
  };
}

export async function fetchUserLikedVideos(
  accessToken,
  {
    userId = "user",
    limit = 40,
    forceRefresh = false,
    shuffle = false,
    excludeIds = [],
    englishOnly = false,
    rng = Math.random
  } = {}
) {
  const cacheKey = `liked:${userId}`;
  const excludeSet = new Set(
    (Array.isArray(excludeIds) ? excludeIds : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean)
  );

  let baseResult = !forceRefresh ? getCached(cacheKey) : null;

  if (!baseResult) {
    const url = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&playlistId=LL&maxResults=${Math.min(50, Math.max(40, limit))}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`YouTube API liked videos request failed (${res.status}): ${errText}`);
    }

    const data = await res.json();
    const rawItems = (data.items || [])
      .map((item) => {
        const videoId = item.snippet?.resourceId?.videoId;
        if (!videoId) return null;
        const thumbs = item.snippet.thumbnails || {};
        const bestThumb =
          thumbs.maxres?.url ||
          thumbs.high?.url ||
          thumbs.medium?.url ||
          thumbs.default?.url ||
          `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

        return {
          id: videoId,
          title: item.snippet.title || "Untitled",
          author: item.snippet.videoOwnerChannelTitle || item.snippet.channelTitle || "YouTube Channel",
          channelId: item.snippet.videoOwnerChannelId || item.snippet.channelId,
          publishedAt: item.snippet.publishedAt || "",
          thumbnail: bestThumb,
          feedSource: "liked"
        };
      })
      .filter(Boolean);

    const detailsMap = await fetchVideosDetails(
      accessToken,
      rawItems.slice(0, 50).map((v) => v.id)
    ).catch(() => new Map());

    const items = rawItems.map((video) => {
      const details = detailsMap.get(video.id);
      return {
        ...video,
        duration: details?.duration ?? 0,
        viewCount: details?.viewCount ?? 0,
        defaultLanguage: details?.defaultLanguage || "",
        defaultAudioLanguage: details?.defaultAudioLanguage || ""
      };
    });

    baseResult = { items };
    setCached(cacheKey, baseResult);
  }

  let ordered = englishOnly ? filterEnglishVideos(baseResult.items) : [...baseResult.items];
  if (shuffle || excludeSet.size > 0) {
    const deprioritized = deprioritizeExcluded(ordered, excludeSet);
    const freshCount = deprioritized.filter((item) => !excludeSet.has(item.id)).length;
    const freshSlice = shuffle ? shuffleItems(deprioritized.slice(0, freshCount), rng) : deprioritized.slice(0, freshCount);
    const seenSlice = shuffle ? shuffleItems(deprioritized.slice(freshCount), rng) : deprioritized.slice(freshCount);
    ordered = [...freshSlice, ...seenSlice];
  }

  return { items: ordered.slice(0, limit) };
}

export async function fetchUserHomeFeed(
  accessToken,
  {
    userId = "user",
    limit = 30,
    forceRefresh = false,
    excludeIds = [],
    shuffle = true,
    englishOnly = false,
    rng = Math.random
  } = {}
) {
  const cacheKey = `home_feed:${userId}`;
  const excludeSet = new Set(
    (Array.isArray(excludeIds) ? excludeIds : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean)
  );

  let baseResult = !forceRefresh ? getCached(cacheKey) : null;

  if (!baseResult) {
    const [subsRes, likedRes] = await Promise.allSettled([
      fetchUserSubscriptions(accessToken, 50),
      fetchUserLikedVideos(accessToken, { userId, limit: 40, forceRefresh })
    ]);

    const subs = subsRes.status === "fulfilled" && Array.isArray(subsRes.value) ? subsRes.value : [];
    const likedItems =
      likedRes.status === "fulfilled" && Array.isArray(likedRes.value?.items)
        ? likedRes.value.items
        : [];

    // Sample a randomized slice of subscribed channels so every refresh explores the full sub list
    const rotatedSubs = shuffleItems(subs, rng);
    const sampledChannelIds = rotatedSubs.slice(0, 16).map((s) => s.channelId);

    let subVideos = [];
    if (sampledChannelIds.length > 0) {
      const uploadsMap = await fetchChannelsUploadPlaylistIds(accessToken, sampledChannelIds).catch(
        () => new Map()
      );
      const uploadPlaylists = sampledChannelIds
        .map((chId) => uploadsMap.get(chId))
        .filter(Boolean)
        .slice(0, 16);

      const nested = await Promise.all(
        uploadPlaylists.map((plId) =>
          fetchPlaylistRecentVideos(accessToken, plId, 5).catch(() => [])
        )
      );
      subVideos = nested.flat();
    }

    const byId = new Map();
    for (const item of subVideos) {
      if (!item?.id || byId.has(item.id)) continue;
      byId.set(item.id, { ...item, feedSource: "subscription" });
    }

    const candidates = Array.from(byId.values());
    const detailsMap = await fetchVideosDetails(
      accessToken,
      candidates.slice(0, 50).map((v) => v.id)
    ).catch(() => new Map());

    const enriched = candidates.map((item) => {
      const details = detailsMap.get(item.id);
      const duration = details?.duration ?? item.duration ?? 0;
      const viewCount = details?.viewCount ?? item.viewCount ?? 0;
      const titleLower = String(item.title || "").toLowerCase();
      const looksShort =
        (duration > 0 && duration <= 62) ||
        titleLower.includes("#short") ||
        titleLower.includes("#shorts");

      return {
        ...item,
        duration,
        viewCount,
        defaultLanguage: details?.defaultLanguage || item.defaultLanguage || "",
        defaultAudioLanguage: details?.defaultAudioLanguage || item.defaultAudioLanguage || "",
        looksShort
      };
    });

    // Prioritize regular full-length videos on the main YouTube page, keeping Shorts as fallback
    const regularVideos = enriched.filter((v) => !v.looksShort);
    const fallbackShorts = enriched.filter((v) => v.looksShort);
    const pool = (regularVideos.length >= 8 ? regularVideos : [...regularVideos, ...fallbackShorts]).map(
      ({ looksShort, ...rest }) => rest
    );

    // Collect distinct creators & titles from subscriptions and liked videos to power interest tailoring
    const likedCreators = [];
    const seenCreator = new Set();
    for (const item of likedItems) {
      const name = String(item?.author || "").trim();
      const key = name.toLowerCase();
      if (!name || key === "youtube" || key === "youtube channel" || seenCreator.has(key)) continue;
      seenCreator.add(key);
      likedCreators.push(name);
    }

    const seedCreators = [];
    const seenSeed = new Set();
    for (const name of [...rotatedSubs.map((s) => s.title), ...likedCreators]) {
      const clean = String(name || "").trim();
      const key = clean.toLowerCase();
      if (!clean || key === "youtube" || key === "youtube channel" || seenSeed.has(key)) continue;
      seenSeed.add(key);
      seedCreators.push(clean);
    }

    const likedTitles = likedItems
      .map((item) => String(item?.title || "").trim())
      .filter(Boolean)
      .slice(0, 30);

    baseResult = {
      items: pool,
      subscriptionsCount: subs.length,
      likedCount: likedItems.length,
      seedCreators: seedCreators.slice(0, 24),
      likedCreators: likedCreators.slice(0, 12),
      likedTitles
    };
    setCached(cacheKey, baseResult);
  }

  let ordered = englishOnly ? filterEnglishVideos(baseResult.items) : [...baseResult.items];
  if (shuffle || excludeSet.size > 0) {
    const deprioritized = deprioritizeExcluded(ordered, excludeSet);
    const freshCount = deprioritized.filter((item) => !excludeSet.has(item.id)).length;
    const freshSlice = shuffle
      ? shuffleItems(deprioritized.slice(0, freshCount), rng)
      : deprioritized.slice(0, freshCount);
    const seenSlice = shuffle
      ? shuffleItems(deprioritized.slice(freshCount), rng)
      : deprioritized.slice(freshCount);
    ordered = [...freshSlice, ...seenSlice];
  }

  const filteredSeedCreators = englishOnly
    ? baseResult.seedCreators.filter((c) => isLikelyEnglishText(c))
    : baseResult.seedCreators;
  const filteredLikedCreators = englishOnly
    ? baseResult.likedCreators.filter((c) => isLikelyEnglishText(c))
    : baseResult.likedCreators;
  const filteredLikedTitles = englishOnly
    ? baseResult.likedTitles.filter((t) => isLikelyEnglishText(t))
    : baseResult.likedTitles;

  return {
    ...baseResult,
    seedCreators: shuffle ? shuffleItems(filteredSeedCreators, rng) : filteredSeedCreators,
    likedCreators: filteredLikedCreators,
    likedTitles: filteredLikedTitles,
    items: ordered.slice(0, limit)
  };
}

export function parseIso8601Duration(iso) {
  if (!iso || typeof iso !== "string") return 0;
  const match = iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (!match) return 0;
  const hours = Number(match[1]) || 0;
  const minutes = Number(match[2]) || 0;
  const seconds = Number(match[3]) || 0;
  return hours * 3600 + minutes * 60 + seconds;
}

export function channelIdToShortsPlaylistId(channelId) {
  const id = String(channelId || "").trim();
  if (id.startsWith("UC") && id.length > 2) {
    return `UUSH${id.slice(2)}`;
  }
  return null;
}

export async function fetchVideosDetails(accessToken, videoIds, { fetchFn = fetch } = {}) {
  const uniqueIds = Array.from(new Set((videoIds || []).filter(Boolean))).slice(0, 50);
  if (uniqueIds.length === 0) return new Map();

  const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,statistics&id=${uniqueIds.join(",")}`;
  const res = await fetchFn(url, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });

  if (!res.ok) {
    return new Map();
  }

  const data = await res.json();
  const map = new Map();
  for (const item of data.items || []) {
    if (!item?.id) continue;
    map.set(item.id, {
      duration: parseIso8601Duration(item.contentDetails?.duration || ""),
      viewCount: Number(item.statistics?.viewCount) || 0,
      defaultLanguage: item.snippet?.defaultLanguage || "",
      defaultAudioLanguage: item.snippet?.defaultAudioLanguage || ""
    });
  }
  return map;
}

function shuffleItems(items, rng = Math.random) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const r = Number(rng());
    const clamped = Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0;
    const j = Math.floor(clamped * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function deprioritizeExcluded(items, excludeSet) {
  if (!excludeSet || excludeSet.size === 0) return items;
  const fresh = [];
  const seen = [];
  for (const item of items) {
    if (excludeSet.has(item.id)) seen.push(item);
    else fresh.push(item);
  }
  return [...fresh, ...seen];
}

export async function fetchUserShortsFeed(
  accessToken,
  {
    userId = "user",
    limit = 30,
    forceRefresh = false,
    excludeIds = [],
    shuffle = false,
    englishOnly = false,
    rng = Math.random
  } = {}
) {
  const cacheKey = `shorts_feed:${userId}`;
  const excludeSet = new Set(
    (Array.isArray(excludeIds) ? excludeIds : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean)
  );

  let baseResult = !forceRefresh ? getCached(cacheKey) : null;

  if (!baseResult) {
    // 1. Fetch subscriptions + recent uploads + liked videos in parallel
    const [subsRes, feedRes, likedRes] = await Promise.allSettled([
      fetchUserSubscriptions(accessToken, 50),
      fetchUserSubscriptionsFeed(accessToken, { userId, limit: 36 }),
      fetchUserLikedVideos(accessToken, { userId, limit: 30 })
    ]);

    const subs = subsRes.status === "fulfilled" && Array.isArray(subsRes.value) ? subsRes.value : [];
    const rotatedSubs = forceRefresh || shuffle ? shuffleItems(subs, rng) : subs;
    const seedCreators = rotatedSubs.slice(0, 10).map((s) => s.title).filter(Boolean);

    // 2. Fetch dedicated channel Shorts playlists (UUSH...) for up to 16 subscribed channels
    const shortsPlaylistIds = rotatedSubs
      .map((s) => channelIdToShortsPlaylistId(s.channelId))
      .filter(Boolean)
      .slice(0, 16);

    const perChannelCount = forceRefresh ? 6 : 5;
    const uushNested = shortsPlaylistIds.length
      ? await Promise.all(
          shortsPlaylistIds.map((plId) =>
            fetchPlaylistRecentVideos(accessToken, plId, perChannelCount).catch(() => [])
          )
        )
      : [];

    const byId = new Map();
    const addCandidate = (item, extra = {}) => {
      if (!item?.id) return;
      const prev = byId.get(item.id);
      if (prev) {
        byId.set(item.id, {
          ...prev,
          ...item,
          fromUush: Boolean(prev.fromUush || extra.fromUush),
          feedSource: prev.fromUush ? prev.feedSource : extra.feedSource || prev.feedSource
        });
      } else {
        byId.set(item.id, {
          ...item,
          fromUush: Boolean(extra.fromUush),
          feedSource: extra.feedSource || "subscription",
          isShort: true
        });
      }
    };

    for (const item of uushNested.flat()) {
      addCandidate(item, { fromUush: true, feedSource: "subscription-short" });
    }
    if (likedRes.status === "fulfilled" && Array.isArray(likedRes.value?.items)) {
      for (const item of likedRes.value.items) {
        addCandidate(item, { feedSource: "liked" });
      }
    }
    if (feedRes.status === "fulfilled" && Array.isArray(feedRes.value?.items)) {
      for (const item of feedRes.value.items) {
        addCandidate(item, { feedSource: "subscription" });
      }
    }

    const candidates = Array.from(byId.values());

    // 3. Enrich with real duration & viewCount (1 quota unit for up to 50 videos)
    const detailsMap = await fetchVideosDetails(
      accessToken,
      candidates.map((c) => c.id)
    ).catch(() => new Map());

    const enriched = candidates.map((item) => {
      const details = detailsMap.get(item.id);
      const duration = details?.duration ?? item.duration ?? 0;
      const viewCount = details?.viewCount ?? item.viewCount ?? 0;
      const titleLower = (item.title || "").toLowerCase();
      const titleLooksShort = titleLower.includes("#short") || titleLower.includes("shorts");
      const isConfirmedShort =
        item.fromUush || (duration > 0 && duration <= 180) || titleLooksShort;

      return {
        id: item.id,
        title: item.title,
        author: item.author,
        channelId: item.channelId,
        publishedAt: item.publishedAt,
        thumbnail: item.thumbnail,
        duration,
        viewCount,
        defaultLanguage: details?.defaultLanguage || item.defaultLanguage || "",
        defaultAudioLanguage: details?.defaultAudioLanguage || item.defaultAudioLanguage || "",
        feedSource: item.feedSource,
        fromUush: item.fromUush,
        isConfirmedShort,
        isShort: true
      };
    });

    // Sort: confirmed Shorts (<= 65s & UUSH first), then by publishedAt descending
    const trueShorts = enriched
      .filter((item) => item.isConfirmedShort)
      .sort((a, b) => {
        const aClassic = a.fromUush || (a.duration > 0 && a.duration <= 65) ? 1 : 0;
        const bClassic = b.fromUush || (b.duration > 0 && b.duration <= 65) ? 1 : 0;
        if (bClassic !== aClassic) return bClassic - aClassic;
        return (new Date(b.publishedAt).getTime() || 0) - (new Date(a.publishedAt).getTime() || 0);
      });

    // Keep full pool cached so refreshes/shuffles can rotate through unseen Shorts
    const pool =
      trueShorts.length >= 6
        ? trueShorts
        : [
            ...trueShorts,
            ...enriched
              .filter((item) => !item.isConfirmedShort)
              .sort((a, b) => (a.duration || 9999) - (b.duration || 9999))
          ];

    baseResult = {
      items: pool.map(({ fromUush, isConfirmedShort, ...rest }) => rest),
      subscriptionsCount: subs.length,
      confirmedShortsCount: trueShorts.length,
      seedCreators
    };
    setCached(cacheKey, baseResult);
  }

  let ordered = englishOnly ? filterEnglishVideos(baseResult.items) : [...baseResult.items];
  if (forceRefresh || shuffle || excludeSet.size > 0) {
    // Shuffle within fresh items and push recently seen Shorts to the back
    const deprioritized = deprioritizeExcluded(ordered, excludeSet);
    const freshCount = deprioritized.filter((item) => !excludeSet.has(item.id)).length;
    const freshSlice = shuffleItems(deprioritized.slice(0, freshCount), rng);
    const seenSlice = shuffleItems(deprioritized.slice(freshCount), rng);
    ordered = [...freshSlice, ...seenSlice];
  }

  return {
    ...baseResult,
    seedCreators: englishOnly
      ? baseResult.seedCreators.filter((c) => isLikelyEnglishText(c))
      : baseResult.seedCreators,
    items: ordered.slice(0, limit)
  };
}

export async function fetchUserPlaylists(accessToken, { userId = "user", limit = 50 } = {}) {
  const cacheKey = `playlists:${userId}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const maxResults = Math.max(1, Math.min(50, Number(limit) || 50));
  const url = `https://www.googleapis.com/youtube/v3/playlists?part=snippet,contentDetails&mine=true&maxResults=${maxResults}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`YouTube API playlists request failed (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const items = (data.items || [])
    .map((item) => {
      if (!item?.id) return null;
      const snippet = item.snippet || {};
      const thumbs = snippet.thumbnails || {};
      const bestThumb =
        thumbs.maxres?.url ||
        thumbs.standard?.url ||
        thumbs.high?.url ||
        thumbs.medium?.url ||
        thumbs.default?.url ||
        "";

      return {
        id: item.id,
        title: snippet.title || "Untitled Playlist",
        description: snippet.description || "",
        author: snippet.channelTitle || "YouTube",
        thumbnail: bestThumb,
        itemCount: Number(item.contentDetails?.itemCount) || 0,
        publishedAt: snippet.publishedAt || "",
        source: "youtube"
      };
    })
    .filter(Boolean);

  const result = { items };
  setCached(cacheKey, result);
  return result;
}

export async function fetchUserPlaylistItems(accessToken, playlistId, { limit = 50 } = {}) {
  const cleanId = String(playlistId || "").trim();
  if (!cleanId) {
    throw new Error("Missing YouTube playlist ID");
  }

  const maxResults = Math.max(1, Math.min(50, Number(limit) || 50));
  const cacheKey = `playlist_items:${cleanId}:${maxResults}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const headers = { Authorization: `Bearer ${accessToken}` };
  const itemsUrl = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails&playlistId=${encodeURIComponent(cleanId)}&maxResults=${maxResults}`;
  const metaUrl = `https://www.googleapis.com/youtube/v3/playlists?part=snippet,contentDetails&id=${encodeURIComponent(cleanId)}`;

  const [itemsRes, metaRes] = await Promise.all([
    fetch(itemsUrl, { headers }),
    fetch(metaUrl, { headers }).catch(() => null)
  ]);

  if (!itemsRes.ok) {
    const errText = await itemsRes.text();
    throw new Error(`YouTube API playlistItems request failed (${itemsRes.status}): ${errText}`);
  }

  const itemsData = await itemsRes.json();
  let metaItem = null;
  if (metaRes && metaRes.ok) {
    const metaData = await metaRes.json().catch(() => null);
    metaItem = Array.isArray(metaData?.items) ? metaData.items[0] : null;
  }

  const items = (itemsData.items || [])
    .map((item) => {
      const snippet = item?.snippet || {};
      const videoId = snippet.resourceId?.videoId || item?.contentDetails?.videoId;
      const title = snippet.title || "";
      if (!videoId || title === "Deleted video" || title === "Private video") {
        return null;
      }
      const thumbs = snippet.thumbnails || {};
      const bestThumb =
        thumbs.maxres?.url ||
        thumbs.high?.url ||
        thumbs.medium?.url ||
        thumbs.default?.url ||
        `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

      return {
        id: videoId,
        title: title || "Untitled",
        author: snippet.videoOwnerChannelTitle || snippet.channelTitle || "YouTube",
        channelId: snippet.videoOwnerChannelId || snippet.channelId || "",
        publishedAt: snippet.publishedAt || "",
        duration: 0,
        viewCount: 0,
        thumbnail: bestThumb
      };
    })
    .filter(Boolean);

  const metaSnippet = metaItem?.snippet || {};
  const metaThumbs = metaSnippet.thumbnails || {};
  const playlistThumb =
    metaThumbs.maxres?.url ||
    metaThumbs.high?.url ||
    metaThumbs.medium?.url ||
    metaThumbs.default?.url ||
    items[0]?.thumbnail ||
    "";

  const result = {
    id: cleanId,
    title: metaSnippet.title || "YouTube Playlist",
    description: metaSnippet.description || "",
    author: metaSnippet.channelTitle || items[0]?.author || "YouTube",
    thumbnail: playlistThumb,
    itemCount: Number(metaItem?.contentDetails?.itemCount) || items.length,
    source: "youtube",
    items
  };
  setCached(cacheKey, result);
  return result;
}
