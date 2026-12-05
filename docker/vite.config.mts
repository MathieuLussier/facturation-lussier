import { mergeConfig } from 'vite';
import base from '../apps/web/vite.config';

export default mergeConfig(base, {
  server: {
    host: '0.0.0.0',
    strictPort: true,
    proxy: { '/api': { target: 'http://api:4001' } },
  },
});
