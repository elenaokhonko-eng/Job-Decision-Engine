# Third-Party Open Source Notices

**Job Decision Engine** is an open-source project licensed under the [MIT License](LICENSE).

This project incorporates and builds upon various third-party open-source libraries and runtime components. All third-party packages used in this software are licensed under permissive, Open Source Initiative (OSI)-approved licenses. There are **no proprietary, closed-source, or commercial dual-licensed components**.

Below is a summary of the primary open-source packages utilized by Job Decision Engine and their respective licenses:

| Package | Purpose | License | Project URL |
| :--- | :--- | :--- | :--- |
| **Electron** | Desktop application runtime | MIT | https://www.electronjs.org |
| **React** | User interface rendering | MIT | https://react.dev |
| **React DOM** | DOM bindings for React | MIT | https://react.dev |
| **Vite** | Frontend build tool and bundler | MIT | https://vitejs.dev |
| **Tailwind CSS** | Utility-first CSS framework | MIT | https://tailwindcss.com |
| **Lucide React** | Open-source iconography | ISC | https://lucide.dev |
| **pg** (node-postgres) | PostgreSQL client for Node.js | MIT | https://node-postgres.com |
| **@neondatabase/serverless** | Serverless Neon PostgreSQL driver | MIT / Apache-2.0 | https://neon.tech |
| **docx** | Programmatic DOCX file generation | MIT | https://docx.js.org |
| **js-yaml** | YAML 1.2 parser and serializer | MIT | https://github.com/nodeca/js-yaml |
| **dotenv** | Environment variable loader | BSD-2-Clause | https://github.com/motdotla/dotenv |
| **@google/genai** | Official Google GenAI SDK | Apache-2.0 | https://github.com/google-gemini/google-genai |
| **@google/generative-ai** | Google Gemini API SDK | Apache-2.0 | https://github.com/google/generative-ai-js |
| **openai** | Official OpenAI API client | Apache-2.0 | https://github.com/openai/openai-node |
| **google-auth-library** | Google OAuth2 and auth primitives | Apache-2.0 | https://github.com/googleapis/google-auth-library-nodejs |
| **googleapis** | Google APIs Node.js client | Apache-2.0 | https://github.com/googleapis/google-api-nodejs-client |
| **electron-builder** | Desktop installer packaging & update feed | MIT | https://www.electron.build |
| **electron-updater** | In-app background update engine | MIT | https://www.electron.build/auto-update |
| **vitest** | Fast unit and integration test framework | MIT | https://vitest.dev |
| **typescript** | Static typing and language toolchain | Apache-2.0 | https://www.typescriptlang.org |

---

## License Texts

Each third-party library is copyrighted by its respective authors. The complete license texts for these open-source dependencies are bundled with the packaged software and can be inspected in the `node_modules` directory of the source repository.


## Vendored reference data

| Data | Purpose | License | Source |
| :--- | :--- | :--- | :--- |
| **Unicode CLDR** territory names and territory containment (`config/reference/iso3166-1.json`, `config/reference/m49-regions.json`; notice in `config/reference/NOTICE-unicode-cldr.txt`) | English country and region names; the region hierarchy of the UN M49 numbering | Unicode License v3 | https://github.com/unicode-org/cldr-json |
| **ISO 3166-1 alpha-2 country codes** (`config/reference/iso3166-1.json`) | The list of assigned codes (facts; ISO allows free use of its country codes) | Not applicable | https://www.iso.org/iso-3166-country-codes.html |
