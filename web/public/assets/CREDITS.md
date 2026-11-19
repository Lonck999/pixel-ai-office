# 素材來源與授權

辦公室畫面（#66）用到的圖。原則：先用 CC0；授權不清楚的一律不用（例如 Pixel Agents 的家具、地板、牆、寵物、字型素材，授權未明，見該專案 issue #355，**沒有使用**）。之後要換成付費素材（例如 LimeZu）時，照 `docs/07_辦公室畫面說明.md` 新增一個素材包即可，不用改程式。

| 素材 | 作者 | 來源網址 | 授權 | 下載日期 | 放在哪裡 | 授權檔 |
| --- | --- | --- | --- | --- | --- | --- |
| MetroCity - Free Top Down Character Pack（角色身體、衣服、頭髮、影子；含同頁的 MetroCity 2.0 西裝與襯衫） | JIK-A-4 | https://jik-a-4.itch.io/metrocity-free-topdown-character-pack | CC0 1.0（頁面 Asset license 欄位：Creative Commons Zero v1.0 Universal） | 2026-11-19 | `packs/default/metrocity/` | `licenses/MetroCity-LICENSE.txt`、`licenses/CC0-1.0-legalcode.txt` |
| Roguelike Indoors（桌子、椅子、流理台、爐子、盆栽） | Kenney（kenney.nl） | https://kenney.nl/assets/roguelike-indoors | CC0 1.0（壓縮檔內 License.txt） | 2026-11-19 | `packs/default/kenney/roguelike-indoor.png` | `licenses/kenney-roguelike-indoors-License.txt` |
| 地板、牆、電腦螢幕、貓、貓窩 | 本專案自製（程式畫的點陣圖） | `web/scripts/generate-original-sprites.mjs` 產生 | 同本專案 | 2026-11-19 | `packs/default/original/` | — |
| 大樓總覽（#67）：外牆、窗戶（暗／亮／半亮／百葉窗）、樓層招牌、屋頂、天線、水塔、大廳、人行道、馬路、驚嘆號、暫停、星星、沙漏、雲 | 本專案自製（程式畫的點陣圖） | `web/scripts/generate-building-sprites.mjs` 產生 | 同本專案 | 2026-11-19 | `packs/default/original/building.png` | — |

- MetroCity 原始壓縮檔沒有附授權檔，授權依作者在下載頁的標示，抄錄於 `licenses/MetroCity-LICENSE.txt`。
- 從原始檔改名：`Character Model.png` → `character-model.png`、`Hairs.png` → `hairs.png`、`Outfit2/4/5/6.png` → `outfit2/4/5/6.png`、`Shadow.png` → `shadow.png`、MetroCity 2.0 的 `Suit.png`／`Suit1.png` → `suit.png`／`suit1.png`、`roguelikeIndoor_transparent.png` → `roguelike-indoor.png`；圖的內容沒有修改。
- 沒有用 `Outfit1.png`（長袍）與 `Outfit3.png`（只有短褲），不適合辦公室；西裝表裡戴帽子的幾款（會跟頭髮層重疊）也沒用。
- CC0 不要求署名，這裡仍然列出作者以示感謝。
- 下載檔 SHA-256：MetroCity.rar `fdfb5061564b2b4ad7e962cf481d2c583ea6f543f15a69161d54df700141467d`；MetroCity 2.0.rar `efccbcdd9171ce8959fea0e9582bc9e6dbfb571474e59e21e775a7e3fc3996ec`；kenney_roguelike-indoors.zip `578cfdb066c4a9de78a52535adaf953728889b2cf268441bd4d338844f7aa586`。
- 大樓總覽人行道上的盆栽沿用上表 Kenney Roguelike Indoors 的 `plant.a`／`plant.b`（CC0），沒有下載新素材。
