import { addon } from '@oakestra/eslint-config/addon';

// The prefix is the one of oakestraAddon() in vite.config.ts and prefix(...) in src/addon.css.
export default addon({ prefix: 'oai', tsconfigRootDir: import.meta.dirname });
