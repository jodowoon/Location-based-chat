import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const server = 'http://127.0.0.1:3000';

export default defineConfig({
  root: 'client',
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  server: {
    host: '127.0.0.1', // 같은 와이파이의 다른 기기에는 열지 않는다. 휴대폰은 npm start 의 https 주소로 쓴다
    port: 5174,
    proxy: {
      // 글자로만 적으면 Vite 가 Host 를 바꿔 보내, 서버가 "다른 사이트에서 온 요청"으로 본다
      '/api': { target: server, changeOrigin: false },
      '/uploads': { target: server, changeOrigin: false },
      '/socket.io': { target: server, ws: true, changeOrigin: false },
    },
  },
});
