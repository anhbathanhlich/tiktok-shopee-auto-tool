const { publishVideo, readTokens } = require('./tiktok-api');

if (!readTokens()) {
  console.error('\n❌ Bạn chưa đăng nhập TikTok!');
  console.error('👉 Hãy chạy lệnh sau trước để cấp quyền:');
  console.error('   node login.js\n');
  process.exit(1);
}

const args = process.argv.slice(2);
const videoPath = args[0] || 'video_demo.mp4';
const title = args[1] || 'Sản phẩm mới cực hot 🔥 #trending #fyp #review';
const privacy = args[2] || 'SELF_ONLY';

publishVideo(videoPath, title, privacy, (msg) => console.log('⏳', msg))
  .then((result) => {
    console.log('\n======================================================');
    if (result.status === 'SUCCESS') {
      console.log('🎉 XUẤT BẢN THÀNH CÔNG! VIDEO ĐÃ LÊN KÊNH TIKTOK!');
    } else {
      console.log('✔ Video đã gửi lên máy chủ TikTok thành công! (Đang xử lý)');
    }
    console.log(`✔ Mã Publish ID: ${result.publish_id}`);
    console.log('======================================================\n');
  })
  .catch((err) => {
    console.error('❌ Lỗi:', err.message);
    process.exit(1);
  });
