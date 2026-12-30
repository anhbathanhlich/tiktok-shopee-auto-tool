const http = require('http');
const url = require('url');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { exec } = require('child_process');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const TOKENS_PATH = path.join(__dirname, 'tokens.json');

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));

const PORT = 3000;
const STATE = 'tiktok_auto_tool_' + Date.now();

// 1. Tạo PKCE (code_verifier và code_challenge) bắt buộc bởi TikTok v2
function base64URLEncode(str) {
  return str.toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest();
}

const codeVerifier = base64URLEncode(crypto.randomBytes(32));
const codeChallenge = base64URLEncode(sha256(codeVerifier));

// 2. Tạo URL ủy quyền TikTok có đầy đủ PKCE
const authUrl = `https://www.tiktok.com/v2/auth/authorize/?client_key=${config.client_key}&scope=${encodeURIComponent(config.scope)}&response_type=code&redirect_uri=${encodeURIComponent(config.redirect_uri)}&state=${STATE}&code_challenge=${codeChallenge}&code_challenge_method=S256`;

console.log('\n======================================================');
console.log('🚀 TIKTOK AUTO POSTING TOOL - ĐĂNG NHẬP LẤY QUYỀN');
console.log('======================================================\n');
console.log('✔ Đã khởi tạo chuẩn bảo mật PKCE (code_challenge & code_verifier).');
console.log('✔ Server đang lắng nghe nhận mã code tại: http://localhost:3000/callback\n');
console.log('👉 HÃY COPY TOÀN BỘ ĐƯỜNG LINK NÀY VÀO TRÌNH DUYỆT CỐC CỐC CỦA BẠN:');
console.log('--------------------------------------------------------------------------------');
console.log(authUrl);
console.log('--------------------------------------------------------------------------------\n');

// Tự động mở trình duyệt
const openCmd = process.platform === 'win32' ? `start "" "${authUrl}"` : `open "${authUrl}"`;
exec(openCmd, () => {});

// 3. Khởi động Web Server tạm thời để nhận mã `code` từ TikTok chuyển về
const server = http.createServer(async (req, res) => {
  const reqUrl = url.parse(req.url, true);

  if (reqUrl.pathname === '/callback') {
    const code = reqUrl.query.code;
    const error = reqUrl.query.error;
    const errorDesc = reqUrl.query.error_description;

    if (error) {
      console.error('❌ Lỗi ủy quyền từ TikTok:', error, errorDesc);
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>❌ Ủy quyền thất bại!</h1><p>${errorDesc || error}</p>`);
      return;
    }

    if (!code) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h1>Không tìm thấy mã code từ TikTok!</h1>');
      return;
    }

    console.log('✔ Đã nhận được mã code từ TikTok:', code);
    console.log('⏳ Đang đổi mã code lấy access_token...');

    try {
      // 4. Gửi request POST đổi code lấy access_token (kèm code_verifier)
      const tokenResponse = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Cache-Control': 'no-cache',
        },
        body: new URLSearchParams({
          client_key: config.client_key,
          client_secret: config.client_secret,
          code: code,
          code_verifier: codeVerifier,
          grant_type: 'authorization_code',
          redirect_uri: config.redirect_uri,
        }),
      });

      const tokenData = await tokenResponse.json();

      if (tokenData.error && tokenData.error !== 'ok' && tokenData.error.code !== 'ok') {
        throw new Error(JSON.stringify(tokenData));
      }

      // Lưu tokens vào file tokens.json
      const payload = {
        access_token: tokenData.access_token || tokenData.data?.access_token,
        refresh_token: tokenData.refresh_token || tokenData.data?.refresh_token,
        open_id: tokenData.open_id || tokenData.data?.open_id,
        expires_in: tokenData.expires_in || tokenData.data?.expires_in,
        scope: tokenData.scope || tokenData.data?.scope,
        saved_at: new Date().toISOString(),
      };

      fs.writeFileSync(TOKENS_PATH, JSON.stringify(payload, null, 2), 'utf-8');

      console.log('\n======================================================');
      console.log('🎉 XÁC THỰC THÀNH CÔNG 100%!');
      console.log('✔ Access Token đã được lưu an toàn tại: tokens.json');
      console.log('✔ Tài khoản TikTok của bạn đã sẵn sàng để đăng video!');
      console.log('======================================================\n');
      console.log('👉 Bây giờ bạn có thể đăng video bằng lệnh:');
      console.log('   node post.js "đường_dẫn_video.mp4" "Tiêu đề video #fyp"\n');

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <div style="font-family: sans-serif; text-align: center; margin-top: 50px;">
          <h1 style="color: #00b894;">🎉 KẾT NỐI TÀI KHOẢN TIKTOK THÀNH CÔNG!</h1>
          <p style="font-size: 18px;">Tool đã lưu Access Token thành công. Bạn có thể đóng tab này lại và quay về Terminal để đăng video tự động!</p>
        </div>
      `);

      setTimeout(() => {
        server.close();
        process.exit(0);
      }, 2000);
    } catch (err) {
      console.error('❌ Lỗi khi đổi Access Token:', err.message);
      res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Lỗi cấp Access Token</h1><p>${err.message}</p>`);
    }
  } else {
    res.writeHead(404);
    res.end('Not Found');
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error('\n⚠️ CẢNH BÁO: Cổng 3000 đang bị chiếm giữ bởi tiến trình cũ!');
    console.error('👉 Dự hãy chạy lệnh này trong PowerShell để giải phóng cổng 3000:');
    console.error('   Get-NetTCPConnection -LocalPort 3000 -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }\n');
    process.exit(1);
  } else {
    console.error('Lỗi server:', err);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[Local Server] Đang lắng nghe kết quả tại port ${PORT}...`);
});
