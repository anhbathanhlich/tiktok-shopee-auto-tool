const http = require('http');
const url = require('url');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  readConfig,
  writeConfig,
  readTokens,
  clearTokens,
  createAuthSession,
  exchangeCodeForToken,
  getTrendingMusic,
  publishVideo,
} = require('./tiktok-api');
const { extractAudioToMp3, mergeAudioIntoVideo, getFfmpegPath } = require('./media-helper');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || __dirname;
const PUBLIC_DIR = path.join(__dirname, 'public');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const MUSIC_DIR = path.join(DATA_DIR, 'music-library');
const POSTS_PATH = path.join(DATA_DIR, 'posts.json');
const MUSIC_DB_PATH = path.join(DATA_DIR, 'music-library.json');
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}
if (!fs.existsSync(MUSIC_DIR)) {
  fs.mkdirSync(MUSIC_DIR, { recursive: true });
}

const pendingAuthSessions = new Map();
let latestCodeVerifier = null;
const activeJobs = new Set();

function readPosts() {
  if (!fs.existsSync(POSTS_PATH)) return [];
  try {
    return JSON.parse(fs.readFileSync(POSTS_PATH, 'utf-8'));
  } catch {
    return [];
  }
}

function writePosts(posts) {
  fs.writeFileSync(POSTS_PATH, JSON.stringify(posts, null, 2), 'utf-8');
}

function readMusicLibrary() {
  if (!fs.existsSync(MUSIC_DB_PATH)) return [];
  try {
    return JSON.parse(fs.readFileSync(MUSIC_DB_PATH, 'utf-8'));
  } catch {
    return [];
  }
}

function writeMusicLibrary(tracks) {
  fs.writeFileSync(MUSIC_DB_PATH, JSON.stringify(tracks, null, 2), 'utf-8');
}

function updatePost(id, patch) {
  const posts = readPosts();
  const idx = posts.findIndex((p) => p.id === id);
  if (idx === -1) return null;
  posts[idx] = { ...posts[idx], ...patch, updatedAt: new Date().toISOString() };
  writePosts(posts);
  return posts[idx];
}

async function processPostJob(id) {
  if (activeJobs.has(id)) return;
  const posts = readPosts();
  const post = posts.find((p) => p.id === id);
  if (!post) return;

  activeJobs.add(id);
  updatePost(id, { status: 'uploading', progress: 'Đang chuẩn bị tải video...', error: null });

  try {
    let finalVideoPath = post.videoPath;
    if (post.localMusicId) {
      const track = readMusicLibrary().find((t) => t.id === post.localMusicId);
      if (!track || !fs.existsSync(track.filePath)) {
        throw new Error('Không tìm thấy bài nhạc đã chọn trong Kho nhạc.');
      }
      updatePost(id, { progress: `Đang ghép nhạc "${track.name}" vào video...` });
      const mergedPath = path.join(UPLOADS_DIR, `merged_${Date.now()}_${path.basename(post.videoPath)}`);
      await mergeAudioIntoVideo(post.videoPath, track.filePath, mergedPath, post.musicMode || 'replace');
      finalVideoPath = mergedPath;
    }

    const result = await publishVideo(
      finalVideoPath,
      post.title,
      post.privacy || 'SELF_ONLY',
      (msg) => {
        updatePost(id, { progress: msg });
      },
      post.musicSoundId || null
    );
    updatePost(id, {
      status: result.status === 'SUCCESS' ? 'published' : 'processing',
      publishId: result.publish_id,
      progress:
        result.status === 'SUCCESS'
          ? 'Đã đăng thành công lên TikTok!'
          : 'Đã gửi lên TikTok, đang chờ xử lý hoàn tất.',
    });
  } catch (err) {
    updatePost(id, {
      status: 'failed',
      progress: 'Đăng thất bại',
      error: err.message,
    });
  } finally {
    activeJobs.delete(id);
  }
}

// Kiểm tra lịch hẹn đăng mỗi 10 giây
setInterval(() => {
  const now = Date.now();
  const posts = readPosts();
  for (const post of posts) {
    if (post.status === 'scheduled' && post.scheduledAt) {
      const target = new Date(post.scheduledAt).getTime();
      if (!Number.isNaN(target) && target <= now) {
        processPostJob(post.id);
      }
    }
  }
}, 10000);

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
      if (body.length > 1024 * 1024) {
        reject(new Error('Payload quá lớn'));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('JSON không hợp lệ'));
      }
    });
    req.on('error', reject);
  });
}

function getAppPassword() {
  if (process.env.APP_PASSWORD) return process.env.APP_PASSWORD;
  try {
    return readConfig().app_password || '';
  } catch {
    return '';
  }
}

function makeSessionToken(password) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(String(password)).digest('hex');
}

function isAuthenticated(req) {
  const pwd = getAppPassword();
  if (!pwd) return true;
  const cookieHeader = req.headers.cookie || '';
  const match = cookieHeader.match(/(?:^|;\s*)auto_post_session=([^;]+)/);
  if (!match) return false;
  return match[1] === makeSessionToken(pwd);
}

const server = http.createServer(async (req, res) => {
  const reqUrl = url.parse(req.url, true);
  const pathname = reqUrl.pathname;

  try {
    // Trang chủ Web UI
    if (req.method === 'GET' && pathname === '/') {
      const htmlPath = path.join(PUBLIC_DIR, 'index.html');
      const html = fs.readFileSync(htmlPath, 'utf-8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // API: Kiểm tra trạng thái khóa mật khẩu web
    if (req.method === 'GET' && pathname === '/api/auth/session') {
      const pwd = getAppPassword();
      sendJson(res, 200, {
        required: Boolean(pwd),
        authenticated: isAuthenticated(req),
      });
      return;
    }

    // API: Đăng nhập vào Web UI
    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req);
      const pwd = getAppPassword();
      if (!pwd || body.password === pwd) {
        const token = makeSessionToken(pwd || 'open');
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Set-Cookie': `auto_post_session=${token}; HttpOnly; Path=/; SameSite=Lax`,
        });
        res.end(JSON.stringify({ ok: true }));
      } else {
        sendJson(res, 401, { error: 'Mật khẩu không đúng!' });
      }
      return;
    }

    // Chặn toàn bộ /api/* khác nếu chưa đăng nhập mật khẩu web
    if (pathname.startsWith('/api/') && !isAuthenticated(req)) {
      sendJson(res, 401, { error: 'Vui lòng đăng nhập mật khẩu web trước.' });
      return;
    }

    // OAuth Callback từ TikTok
    if (req.method === 'GET' && pathname === '/callback') {
      const { code, state, error, error_description } = reqUrl.query;
      if (error) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<h1>❌ Ủy quyền thất bại</h1><p>${error_description || error}</p><a href="/">Quay lại trang chủ</a>`);
        return;
      }
      if (!code) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>❌ Không tìm thấy mã code từ TikTok</h1><a href="/">Quay lại trang chủ</a>');
        return;
      }

      const verifier = (state && pendingAuthSessions.has(state)) ? pendingAuthSessions.get(state) : latestCodeVerifier;
      await exchangeCodeForToken(code, verifier);
      if (state) pendingAuthSessions.delete(state);

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <!doctype html>
        <html lang="vi">
        <head><meta charset="utf-8"><title>Kết nối thành công</title></head>
        <body style="font-family: system-ui, sans-serif; background:#0f1117; color:#f3f4f6; display:flex; align-items:center; justify-content:center; height:100vh; margin:0;">
          <div style="text-align:center; background:#181b24; padding:32px 40px; border-radius:16px; border:1px solid #2a2f3d;">
            <h2 style="color:#10b981; margin-top:0;">🎉 Kết nối tài khoản TikTok thành công!</h2>
            <p style="color:#9ca3af;">Đang chuyển về bảng điều khiển...</p>
            <script>setTimeout(() => { window.location.href = '/'; }, 1200);</script>
          </div>
        </body>
        </html>
      `);
      return;
    }

    // API: Trạng thái hệ thống
    if (req.method === 'GET' && pathname === '/api/status') {
      const config = readConfig();
      const tokens = readTokens();
      const posts = readPosts();
      sendJson(res, 200, {
        connected: Boolean(tokens && tokens.access_token),
        account: tokens
          ? {
              openId: tokens.open_id,
              scope: tokens.scope,
              savedAt: tokens.saved_at,
            }
          : null,
        config: {
          client_key: config.client_key,
          has_secret: Boolean(config.client_secret),
          has_gemini_key: Boolean(config.gemini_api_key),
          has_openai_key: Boolean(config.openai_api_key),
          redirect_uri: config.redirect_uri,
          scope: config.scope,
        },
        posts,
      });
      return;
    }

    // API: Cập nhật config
    if (req.method === 'POST' && pathname === '/api/config') {
      const body = await readJsonBody(req);
      const current = readConfig();
      const updated = {
        ...current,
        client_key: (body.client_key || current.client_key).trim(),
        client_secret: body.client_secret ? body.client_secret.trim() : current.client_secret,
        gemini_api_key: body.gemini_api_key !== undefined
          ? (body.gemini_api_key ? body.gemini_api_key.trim() : current.gemini_api_key)
          : current.gemini_api_key,
        openai_api_key: body.openai_api_key !== undefined
          ? (body.openai_api_key ? body.openai_api_key.trim() : current.openai_api_key)
          : current.openai_api_key,
        app_password: body.app_password !== undefined
          ? (body.app_password ? body.app_password.trim() : current.app_password)
          : current.app_password,
        redirect_uri: (body.redirect_uri || current.redirect_uri).trim(),
      };
      writeConfig(updated);
      sendJson(res, 200, { ok: true });
      return;
    }

    // API: Tạo link đăng nhập TikTok PKCE
    if (req.method === 'GET' && pathname === '/api/auth-url') {
      const session = createAuthSession();
      pendingAuthSessions.set(session.state, session.codeVerifier);
      latestCodeVerifier = session.codeVerifier;
      sendJson(res, 200, { authUrl: session.authUrl });
      return;
    }

    // API: Đổi mã code từ URL callback dán tay (khi dùng Redirect URI https://...)
    if (req.method === 'POST' && pathname === '/api/exchange-callback') {
      const body = await readJsonBody(req);
      const raw = (body.callbackUrl || '').trim();
      if (!raw) {
        sendJson(res, 400, { error: 'Vui lòng dán đường link sau khi ủy quyền.' });
        return;
      }

      let parsed;
      try {
        parsed = new URL(raw);
      } catch {
        sendJson(res, 400, { error: 'Đường link không hợp lệ. Hãy copy toàn bộ thanh địa chỉ trình duyệt.' });
        return;
      }

      const code = parsed.searchParams.get('code');
      const state = parsed.searchParams.get('state');
      const error = parsed.searchParams.get('error');
      if (error) {
        sendJson(res, 400, { error: parsed.searchParams.get('error_description') || error });
        return;
      }
      if (!code) {
        sendJson(res, 400, { error: 'Không tìm thấy tham số code= trong đường link.' });
        return;
      }

      const verifier = (state && pendingAuthSessions.has(state)) ? pendingAuthSessions.get(state) : latestCodeVerifier;
      await exchangeCodeForToken(code, verifier);
      if (state) pendingAuthSessions.delete(state);
      sendJson(res, 200, { ok: true });
      return;
    }

    // API: Đăng xuất / xóa token
    if (req.method === 'POST' && pathname === '/api/logout') {
      clearTokens();
      sendJson(res, 200, { ok: true });
      return;
    }

    // API: Upload file video (.mp4) dạng binary stream
    if (req.method === 'POST' && pathname === '/api/upload') {
      const rawName = decodeURIComponent(req.headers['x-file-name'] || 'video.mp4');
      const safeBase = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_');
      const fileName = `${Date.now()}_${safeBase}`;
      const destPath = path.join(UPLOADS_DIR, fileName);

      const writeStream = fs.createWriteStream(destPath);
      req.pipe(writeStream);

      writeStream.on('finish', () => {
        const size = fs.statSync(destPath).size;
        sendJson(res, 200, { ok: true, fileName, videoPath: destPath, size });
      });
      writeStream.on('error', (err) => {
        sendJson(res, 500, { error: 'Lỗi lưu file: ' + err.message });
      });
      return;
    }

    // API: Gợi ý Tiêu đề, Mô tả & Hashtag bằng AI (Gemini hoặc mẫu thông minh)
    if (req.method === 'POST' && pathname === '/api/ai/suggest') {
      const body = await readJsonBody(req);
      const userPrompt = (body.prompt || '').trim();
      const style = body.style || 'review';
      const videoPath = body.videoPath;
      const hasVideo = Boolean(videoPath && fs.existsSync(videoPath));
      const config = readConfig();

      if (!userPrompt && !hasVideo) {
        sendJson(res, 400, { error: 'Vui lòng chọn video .mp4 hoặc nhập mô tả sản phẩm trước!' });
        return;
      }

      if (config.gemini_api_key || config.openai_api_key) {
        const framesBase64 = [];
        // Trích tối đa 3 khung hình (đầu, giữa, cuối) từ video để AI nhìn nội dung video
        if (hasVideo) {
          try {
            const ffmpeg = await getFfmpegPath();
            const { execFile } = require('child_process');
            const timestamps = ['00:00:00.3', '00:00:01.5', '00:00:02.8'];
            for (let i = 0; i < timestamps.length; i++) {
              const framePath = path.join(UPLOADS_DIR, `frame_${Date.now()}_${i}.jpg`);
              try {
                await new Promise((resolve, reject) => {
                  execFile(ffmpeg, ['-y', '-ss', timestamps[i], '-i', videoPath, '-frames:v', '1', '-q:v', '4', framePath], (err) => {
                    if (err) reject(err);
                    else resolve();
                  });
                });
                if (fs.existsSync(framePath)) {
                  framesBase64.push(fs.readFileSync(framePath).toString('base64'));
                  fs.unlinkSync(framePath);
                }
              } catch {
                if (fs.existsSync(framePath)) fs.unlinkSync(framePath);
              }
            }
          } catch {
            // Bỏ qua nếu không trích được khung hình
          }
        }
        console.log(`[AI Suggest] Extracted ${framesBase64.length} frames, prompt="${userPrompt}"`);

        const styleMap = {
          review: 'Review chân thật, nêu điểm nổi bật quan sát được',
          sale: 'Flash Sale / Chốt đơn, tập trung kêu gọi hành động',
          tips: 'Chia sẻ mẹo hay, giá trị hữu ích',
          trend: 'Trẻ trung, bắt trend TikTok, thu hút bình luận',
        };
        const instruction =
          `Bạn là người viết nội dung video ngắn TikTok bằng tiếng Việt.\n` +
          `Phong cách ưu tiên: ${styleMap[style] || styleMap.review}.\n` +
          (userPrompt ? `Thông tin bổ sung: "${userPrompt}".\n` : ``) +
          (framesBase64.length > 0
            ? `Hãy quan sát kỹ đồ vật / cảnh quay trong ${framesBase64.length} khung hình video đính kèm để nhận diện đúng chủ thể và viết nội dung xoay quanh đúng đồ vật/cảnh đó.\n`
            : ``) +
          `Hãy viết 5 gợi ý khác nhau theo 5 góc: (1) review/giới thiệu, (2) câu hỏi thu hút, (3) điểm nổi bật, (4) trải nghiệm/thử thách, (5) gợi ý mua/sở hữu.\n` +
          `Mỗi gợi ý viết thành 1 chuỗi gồm: Tiêu đề ngắn (tối đa 60 ký tự) + " | " + Mô tả ngắn (tối đa 150 ký tự) + 4 hashtag liên quan trực tiếp đến đồ vật thấy trong hình.\n` +
          `QUY TẮC: Không tự bịa giá tiền cụ thể (như 99k) hay điểm số (như 9.5/10) nếu không thấy trong hình/mô tả. ` +
          `Chỉ trả về JSON thuần: ["gợi ý 1", "gợi ý 2", "gợi ý 3", "gợi ý 4", "gợi ý 5"], không kèm markdown.`;

        let rawText = '';
        let source = 'gemini';

        if (config.gemini_api_key) {
          const parts = framesBase64.map((b64) => ({ inline_data: { mime_type: 'image/jpeg', data: b64 } }));
          parts.push({ text: instruction });

          const aiRes = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(config.gemini_api_key)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ contents: [{ parts }] }),
            }
          );
          const aiData = await aiRes.json();
          rawText = aiData.candidates?.[0]?.content?.parts?.[0]?.text || '';
          if (!aiRes.ok || !rawText) {
            throw new Error(aiData.error?.message || 'Không gọi được Gemini API');
          }
        } else {
          source = 'openai';
          const content = [{ type: 'text', text: instruction }];
          for (const b64 of framesBase64) {
            content.push({
              type: 'image_url',
              image_url: { url: `data:image/jpeg;base64,${b64}` },
            });
          }

          const aiRes = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${config.openai_api_key}`,
            },
            body: JSON.stringify({
              model: 'gpt-4o-mini',
              messages: [{ role: 'user', content }],
              temperature: 0.7,
            }),
          });
          const aiData = await aiRes.json();
          rawText = aiData.choices?.[0]?.message?.content || '';
          if (!aiRes.ok || !rawText) {
            throw new Error(aiData.error?.message || 'Không gọi được OpenAI API');
          }
        }

        let suggestions = [];
        try {
          const cleaned = rawText.replace(/```json|```/g, '').trim();
          const parsed = JSON.parse(cleaned);
          if (parsed && parsed.error) {
            throw new Error(parsed.error);
          }
          suggestions = Array.isArray(parsed) ? parsed : [];
        } catch (parseErr) {
          if (parseErr.message && !parseErr.message.includes('JSON')) {
            throw parseErr;
          }
          suggestions = rawText
            .split(/\n{2,}/)
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 5);
        }

        sendJson(res, 200, { source, suggestions });
        return;
      }

      if (!userPrompt) {
        sendJson(res, 400, {
          error: 'Chưa có Gemini API Key nên AI chưa thể nhìn video. Hãy nhập mô tả ngắn (vd: Khối Rubik 3x3) hoặc dán Gemini API Key vào Cài đặt App API!',
        });
        return;
      }

      // Chế độ mẫu nhanh khi có mô tả từ người dùng nhưng chưa cấu hình Gemini Key
      const topic = userPrompt;
      const tagTopic = topic
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9\s]/g, '')
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .join('');
      const extraTag = tagTopic ? `#${tagTopic}` : '#sanphamhot';

      const templates = {
        review: [
          `Review thực tế ${topic} 🔥 | Dùng rồi mới thấy đáng tiền thật sự, nhỏ gọn mà tiện cực kỳ! #review ${extraTag} #trending #fyp`,
          `Có nên mua ${topic}? 🤔 | Xem hết video để thấy chất lượng thực tế trước khi chốt đơn nhé! #danhgia ${extraTag} #tiktokshop #fyp`,
          `Top món đồ đáng thử: ${topic} ✨ | Ai đang tìm thì lưu lại ngay kẻo trôi bài nha! #goiy ${extraTag} #reviewchanthat #fyp`,
          `Unbox nhanh ${topic} 📦 | Nhìn tận mắt mới thấy độ hoàn thiện quá ổn áp trong tầm giá! #unbox ${extraTag} #hanghot #fyp`,
          `Chấm điểm 9.5/10 cho ${topic} ⭐ | Phù hợp dùng hàng ngày hoặc làm quà tặng đều xịn! #decor ${extraTag} #xuhuong #fyp`,
        ],
        sale: [
          `Deal hời hôm nay: ${topic} ⚡ | Giá đang giảm sâu số lượng có hạn, chốt sớm kẻo hết nhé cả nhà! #flashsale ${extraTag} #sandeal #fyp`,
          `Săn ngay ${topic} giá cực êm 🔥 | Khung giờ vàng hôm nay, chậm tay là tiếc lắm luôn! #giamgia ${extraTag} #dealsoc #fyp`,
          `Chỉ hôm nay: ${topic} 💥 | Nhanh tay rinh ngay kẻo hết size/màu đẹp nha mọi người! #chotdon ${extraTag} #shopping #fyp`,
          `Xả kho giá sốc ${topic} 🏷️ | Giá rẻ bất ngờ mà chất lượng vẫn chuẩn chỉnh từng chi tiết! #xakho ${extraTag} #tiktokshop #fyp`,
          `Mua 1 được 2 với ${topic} 🎁 | Ưu đãi có hạn trong phiên live/video hôm nay thôi nha! #uudai ${extraTag} #muasam #fyp`,
        ],
        tips: [
          `Mẹo hay với ${topic} ✨ | Áp dụng thử cách này vừa nhanh vừa nhàn hơn hẳn luôn! #meohay ${extraTag} #tips #fyp`,
          `3 giây biết ngay cách dùng ${topic} hiệu quả 💡 | Lưu lại để khi cần là có dùng liền nha! #chiase ${extraTag} #kienthuc #fyp`,
          `Bí quyết dùng ${topic} cực chuẩn 🔥 | Ít ai để ý điểm này nhưng làm theo hiệu quả bất ngờ! #lifehack ${extraTag} #trending #fyp`,
          `Đừng dùng ${topic} theo cách cũ nữa ❌ | Thử ngay mẹo nhỏ này đảm bảo ưng ý liền! #huongdan ${extraTag} #meovat #fyp`,
          `Tổng hợp lưu ý khi chọn ${topic} 📌 | Giúp bạn tiết kiệm kha khá thời gian và chi phí! #kinhnghiem ${extraTag} #fyp`,
        ],
        trend: [
          `Ủa alo ${topic} mà xịn vậy luôn á? 😳 | Xem tới cuối mới thấy bất ngờ nha! #xuhuong ${extraTag} #trending #fyp`,
          `Đừng bỏ qua ${topic} nếu bạn chưa thử 👀 | Đang hot rần rần mấy hôm nay luôn đó! #hottrend ${extraTag} #tiktok #fyp`,
          `Test thử ${topic} xem có như lời đồn 🔥 | Kết quả ngoài mong đợi luôn mọi người ơi! #testthu ${extraTag} #viral #fyp`,
          `Cảnh báo nghiện ${topic} 🚨 | Mua thử 1 lần xong là muốn chốt thêm liền! #musttry ${extraTag} #review #fyp`,
          `Ai cũng hỏi ${topic} mua ở đâu 💬 | Hôm nay mình lên video giải đáp luôn cho cả nhà nha! #giadung ${extraTag} #fyp`,
        ],
      };

      sendJson(res, 200, {
        source: 'template',
        suggestions: templates[style] || templates.review,
      });
      return;
    }

    // API: Lấy danh sách Kho nhạc cá nhân
    if (req.method === 'GET' && pathname === '/api/music/library') {
      sendJson(res, 200, { tracks: readMusicLibrary() });
      return;
    }

    // API: Nghe thử file nhạc trong Kho
    if (req.method === 'GET' && pathname.startsWith('/api/music/file/')) {
      const id = pathname.replace('/api/music/file/', '');
      const track = readMusicLibrary().find((t) => t.id === id);
      if (!track || !fs.existsSync(track.filePath)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const stat = fs.statSync(track.filePath);
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': stat.size,
      });
      fs.createReadStream(track.filePath).pipe(res);
      return;
    }

    // API: Thêm nhạc vào Kho (.mp3 hoặc tự tách nhạc từ .mp4)
    if (req.method === 'POST' && pathname === '/api/music/library') {
      const rawName = decodeURIComponent(req.headers['x-file-name'] || 'music.mp3');
      const ext = path.extname(rawName).toLowerCase() || '.mp3';
      const baseName = path.basename(rawName, ext).replace(/[^a-zA-Z0-9._\-\s]/g, '_').trim() || 'nhac';
      const id = 'music_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
      const tempPath = path.join(MUSIC_DIR, `${id}_raw${ext}`);
      const finalMp3Path = path.join(MUSIC_DIR, `${id}.mp3`);

      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(tempPath);
        req.pipe(ws);
        ws.on('finish', resolve);
        ws.on('error', reject);
      });

      try {
        if (ext === '.mp3') {
          fs.renameSync(tempPath, finalMp3Path);
        } else {
          await extractAudioToMp3(tempPath, finalMp3Path);
          if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
        }
      } catch (err) {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
        throw new Error('Không tách được nhạc từ file: ' + err.message);
      }

      const track = {
        id,
        name: baseName,
        sourceExt: ext,
        fileName: `${id}.mp3`,
        filePath: finalMp3Path,
        size: fs.statSync(finalMp3Path).size,
        createdAt: new Date().toISOString(),
      };
      const tracks = readMusicLibrary();
      tracks.unshift(track);
      writeMusicLibrary(tracks);

      sendJson(res, 200, { ok: true, track });
      return;
    }

    // API: Xóa nhạc khỏi Kho
    if (req.method === 'DELETE' && pathname.startsWith('/api/music/library/')) {
      const id = pathname.replace('/api/music/library/', '');
      const tracks = readMusicLibrary();
      const target = tracks.find((t) => t.id === id);
      if (target && fs.existsSync(target.filePath)) {
        fs.unlinkSync(target.filePath);
      }
      writeMusicLibrary(tracks.filter((t) => t.id !== id));
      sendJson(res, 200, { ok: true });
      return;
    }

    // API: Lấy danh sách nhạc thịnh hành từ Commercial Music Library
    if (req.method === 'GET' && pathname === '/api/music/trending') {
      const tracks = await getTrendingMusic();
      sendJson(res, 200, { tracks });
      return;
    }

    // API: Tạo bài đăng (đăng ngay hoặc hẹn giờ)
    if (req.method === 'POST' && pathname === '/api/posts') {
      const body = await readJsonBody(req);
      if (!body.videoPath || !fs.existsSync(body.videoPath)) {
        sendJson(res, 400, { error: 'File video không tồn tại. Vui lòng chọn hoặc tải video lên trước.' });
        return;
      }

      const id = 'post_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
      const isScheduled = Boolean(body.scheduledAt);
      const newPost = {
        id,
        videoPath: body.videoPath,
        fileName: body.fileName || path.basename(body.videoPath),
        title: (body.title || '').trim() || 'Video mới #fyp',
        privacy: body.privacy || 'SELF_ONLY',
        localMusicId: body.localMusicId || null,
        musicMode: body.musicMode || 'replace',
        musicSoundId: body.musicSoundId || null,
        musicTitle: body.musicTitle || null,
        status: isScheduled ? 'scheduled' : 'uploading',
        scheduledAt: body.scheduledAt || null,
        progress: isScheduled ? 'Đang chờ đến giờ hẹn...' : 'Đang khởi tạo...',
        publishId: null,
        error: null,
        createdAt: new Date().toISOString(),
      };

      const posts = readPosts();
      posts.unshift(newPost);
      writePosts(posts);

      if (!isScheduled) {
        processPostJob(id);
      }

      sendJson(res, 200, { ok: true, post: newPost });
      return;
    }

    // API: Xóa bài khỏi danh sách
    if (req.method === 'DELETE' && pathname.startsWith('/api/posts/')) {
      const id = pathname.replace('/api/posts/', '');
      const posts = readPosts().filter((p) => p.id !== id);
      writePosts(posts);
      sendJson(res, 200, { ok: true });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  } catch (err) {
    sendJson(res, 500, { error: err.message || 'Lỗi máy chủ' });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error('⚠️ Cổng 3000 đang được sử dụng. Hãy tắt tiến trình cũ trước khi chạy server.');
    process.exit(1);
  }
  console.error(err);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🚀 Web UI đang chạy tại: http://localhost:${PORT}`);
  console.log('👉 Mở trình duyệt và truy cập http://localhost:3000 để sử dụng.\n');
});
