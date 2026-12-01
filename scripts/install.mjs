// 빌드 결과를 볼트 플러그인 폴더로 복사 (심볼릭 링크는 Obsidian Sync가 따라가지 않으므로 복사)
import { copyFileSync, mkdirSync } from "fs";
import { homedir } from "os";
const vault = process.env.VAULT ?? `${homedir()}/Github/Obsidian/나의지식`;
const dest = `${vault}/.obsidian/plugins/gtasks-dayplanner`;
mkdirSync(dest, { recursive: true });
for (const f of ["main.js", "manifest.json", "styles.css"]) copyFileSync(f, `${dest}/${f}`);
console.log("installed →", dest);
