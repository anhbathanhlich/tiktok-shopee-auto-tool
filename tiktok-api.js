const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || __dirname;
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const TOKENS_PATH = path.join(DATA_DIR, 'tokens.json');

function ensureConfigExists() {
  if (fs.existsSync(CONFIG_PATH)) return;
  const fallback = {
    client_key: process.env.TIKTOK_CLIENT_KEY || '',
    client_secret: process.env.TIKTOK_CLIENT_SECRET || '',
    redirect_uri: process.env.TIKTOK_REDIRECT_URI || 'https://example.com/callback',
    scope: process.env.TIKTOK_SCOPE || 'user.info.basic,video.upload,video.publish,discovery.cml.read',
    openai_api_key: process.env.OPENAI_API_KEY || '',
    gemini_api_key: process.env.GEMINI_API_KEY || '',
    app_password: process.env.APP_PASSWORD || '',
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(fallback, null, 2), 'utf-8');
}

function readConfig() {
  ensureConfigExists();
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
}

function writeConfig(newConfig) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(newConfig, null, 2), 'utf-8');
}

function readTokens() {
  if (!fs.existsSync(TOKENS_PATH)) return null;
  try {
    return JSON.parse(fs.readFileSync(TOKENS_PATH, 'utf-8'));
  } catch {
    return null;
  }
}

function writeTokens(tokens) {
  fs.writeFileSync(TOKENS_PATH, JSON.stringify(tokens, null, 2), 'utf-8');
}

function clearTokens() {
  if (fs.existsSync(TOKENS_PATH)) {
    fs.unlinkSync(TOKENS_PATH);
  }
}

function base64URLEncode(str) {
  return str
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest();
}

function createAuthSession() {
  const config = readConfig();
  const state = 'tiktok_auto_tool_' + Date.now();

  const authUrl =
    `https://www.tiktok.com/v2/auth/authorize/` +
    `?client_key=${encodeURIComponent(config.client_key)}` +
    `&scope=${encodeURIComponent(config.scope)}` +
    `&response_type=code` +
    `&redirect_uri=${encodeURIComponent(config.redirect_uri)}` +
    `&state=${encodeURIComponent(state)}`;

  return { state, codeVerifier: null, authUrl };
}

async function exchangeCodeForToken(code, codeVerifier) {
  const config = readConfig();
  const params = new URLSearchParams({
    client_key: config.client_key,
    client_secret: config.client_secret,
    code,
    grant_type: 'authorization_code',
    redirect_uri: config.redirect_uri,
  });
  if (codeVerifier) {
    params.set('code_verifier', codeVerifier);
  }

  const tokenResponse = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Cache-Control': 'no-cache',
    },
    body: params,
  });

  const tokenData = await tokenResponse.json();
  if (tokenData.error && tokenData.error !== 'ok' && tokenData.error.code !== 'ok') {
    console.error('[TikTok OAuth Error]', JSON.stringify(tokenData));
    throw new Error(tokenData.error_description || JSON.stringify(tokenData));
  }

  const payload = {
    access_token: tokenData.access_token || tokenData.data?.access_token,
    refresh_token: tokenData.refresh_token || tokenData.data?.refresh_token,
    open_id: tokenData.open_id || tokenData.data?.open_id,
    expires_in: tokenData.expires_in || tokenData.data?.expires_in,
    scope: tokenData.scope || tokenData.data?.scope,
    saved_at: new Date().toISOString(),
  };

  if (!payload.access_token) {
    throw new Error('Không nhận được access_token từ TikTok: ' + JSON.stringify(tokenData));
  }

  writeTokens(payload);
  return payload;
}

async function refreshAccessTokenIfNeeded(tokens) {
  const config = readConfig();
  const savedAt = new Date(tokens.saved_at || 0).getTime();
  const elapsedSeconds = (Date.now() - savedAt) / 1000;

  if (elapsedSeconds > 80000 && tokens.refresh_token) {
    const res = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_key: config.client_key,
        client_secret: config.client_secret,
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
      }),
    });
    const data = await res.json();
    if (data.access_token) {
      const updated = {
        ...tokens,
        access_token: data.access_token,
        refresh_token: data.refresh_token || tokens.refresh_token,
        saved_at: new Date().toISOString(),
      };
      writeTokens(updated);
      return updated;
    }
  }
  return tokens;
}

async function getClientAccessToken() {
  const config = readConfig();
  const res = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Cache-Control': 'no-cache',
    },
    body: new URLSearchParams({
      client_key: config.client_key,
      client_secret: config.client_secret,
      grant_type: 'client_credentials',
    }),
  });
  const data = await res.json();
  if (!data.access_token) {
    throw new Error(data.error_description || JSON.stringify(data));
  }
  return data.access_token;
}

async function getTrendingMusic() {
  const clientToken = await getClientAccessToken();

  const res = await fetch('https://open.tiktokapis.com/v2/discovery/cml/trending_list/', {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${clientToken}`,
      'Content-Type': 'application/json',
    },
  });

  const data = await res.json();
  if (data.error && data.error.code !== 'ok') {
    throw new Error(data.error.message || JSON.stringify(data.error));
  }

  const rawList = data.data?.list || data.data?.song_clips || [];
  return rawList.map((item) => ({
    song_clip_id:
      item.trending_song_clip?.song_clip_id ||
      item.full_duration_song_clip?.song_clip_id ||
      item.song_clip_id ||
      item.commercial_music_id ||
      '',
    title: item.commercial_music_name || item.title || 'Track',
    artist: item.artist || (Array.isArray(item.artists) ? item.artists.join(', ') : ''),
    duration: item.trending_song_clip?.duration || item.duration || '?',
    preview_url:
      item.trending_song_clip?.preview_url ||
      item.full_duration_song_clip?.preview_url ||
      item.preview_url ||
      '',
  }));
}

async function publishVideo(videoPath, title, privacy = 'SELF_ONLY', onProgress = () => {}, musicSoundId = null) {
  let tokens = readTokens();
  if (!tokens || !tokens.access_token) {
    throw new Error('Chưa kết nối tài khoản TikTok. Vui lòng đăng nhập trước.');
  }

  if (!fs.existsSync(videoPath)) {
    throw new Error(`Không tìm thấy file video tại: "${videoPath}"`);
  }

  tokens = await refreshAccessTokenIfNeeded(tokens);
  const fileSize = fs.statSync(videoPath).size;

  const postInfo = {
    title,
    privacy_level: privacy,
    disable_duet: false,
    disable_comment: false,
    disable_stitch: false,
    video_cover_timestamp_ms: 1000,
  };
  if (musicSoundId) {
    postInfo.music_sound_info = {
      music_sound_id: String(musicSoundId),
    };
  }

  onProgress('Đang khởi tạo phiên upload với TikTok...');
  const initRes = await fetch('https://open.tiktokapis.com/v2/post/publish/video/init/', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    body: JSON.stringify({
      post_info: postInfo,
      source_info: {
        source: 'FILE_UPLOAD',
        video_size: fileSize,
        chunk_size: fileSize,
        total_chunk_count: 1,
      },
    }),
  });

  const initData = await initRes.json();
  if (initData.error && initData.error.code !== 'ok') {
    throw new Error(initData.error.message || JSON.stringify(initData.error));
  }

  const { upload_url, publish_id } = initData.data;
  onProgress(`Đang tải video lên server TikTok (${(fileSize / 1024 / 1024).toFixed(2)} MB)...`);

  const videoBuffer = fs.readFileSync(videoPath);
  const uploadRes = await fetch(upload_url, {
    method: 'PUT',
    headers: {
      'Content-Type': 'video/mp4',
      'Content-Range': `bytes 0-${fileSize - 1}/${fileSize}`,
      'Content-Length': fileSize.toString(),
    },
    body: videoBuffer,
  });

  if (!uploadRes.ok) {
    const errText = await uploadRes.text();
    throw new Error(`Upload video thất bại (HTTP ${uploadRes.status}): ${errText}`);
  }

  onProgress('Đang kiểm tra trạng thái xử lý của TikTok...');
  for (let attempt = 1; attempt <= 10; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    try {
      const statusRes = await fetch('https://open.tiktokapis.com/v2/post/publish/status/fetch/', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokens.access_token}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: JSON.stringify({ publish_id }),
      });

      const statusData = await statusRes.json();
      const status = statusData.data?.status;
      onProgress(`Kiểm tra lần ${attempt}: ${status || 'PROCESSING'}`);

      if (status === 'SUCCESS' || status === 'PUBLISH_COMPLETE') {
        return { publish_id, status: 'SUCCESS' };
      }
      if (status === 'FAILED') {
        throw new Error(statusData.data?.fail_reason || 'TikTok báo xử lý video thất bại');
      }
    } catch (err) {
      if (err.message && !err.message.includes('fetch')) {
        throw err;
      }
    }
  }

  return { publish_id, status: 'PROCESSING' };
}

module.exports = {
  readConfig,
  writeConfig,
  readTokens,
  writeTokens,
  clearTokens,
  createAuthSession,
  exchangeCodeForToken,
  getTrendingMusic,
  publishVideo,
};
