import { defineConfig } from 'vite';
import basicSsl from '@vitejs/plugin-basic-ssl';

// `npm run dev:https` sirve por HTTPS en la red local: los teléfonos solo
// permiten el micrófono (getUserMedia) en contextos seguros.
export default defineConfig(({ mode }) => ({
  plugins: mode === 'https' ? [basicSsl()] : [],
}));
