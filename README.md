# ColorDNA (Subako Function + Agent)

> 🏆 **Subako Hackathon Vol. 2 優勝（最優秀賞）作品**

**Copy the mood. Keep the moment.**

好きな写真（参考画像）から色彩的特徴（ColorDNA）を CIELAB 空間で抽出し、別の写真の構図・人物・解像度を一切変えずに色調だけを移植・自然言語で再調整できる AI カラーグレーディングエージェントです。

![ColorDNA Color Profile Card](docs/color-profile-card.jpg)

## 収録ツール（Subako Function: `color-dna`）

| ツール | 役割 |
|---|---|
| `extract_color_dna` | PNG/JPEG の EXIF 向き正規化・CIELAB 統計（平均/標準偏差）・明るさ/彩度/コントラスト・階調別色傾向（Shadows/Midtones/Highlights）・K-means 代表色 5 色を抽出し、再利用可能な JSON とパレットカード PNG を生成 |
| `transfer_color` | CIELAB Reinhard 統計転送＋階調別カラーグレーディング＋肌色保護ソフトマスク＋彩度/コントラスト/色温度調整を実行。元画像上書き禁止・決定論的出力・透過 PNG の Alpha 維持・設定 JSON 保存 |
| `evaluate_transfer` | 出力画像を再読み込みして CIELAB 色分布距離の縮小率・クリッピング率・寸法維持を定量検証し、自律再調整ループ用の警告・調整指針を返す |
| `render_comparison` | `REFERENCE | ORIGINAL | RESULT` の横並び 3 列比較シート PNG（各画像の 5 色パレット＋L* ヒストグラム＋a*/b* 色傾向＋距離縮小率）を生成 |
| `export_lut` | 確定した色変換設定から標準 Adobe 3D `.cube` LUT（既定 33×33×33 = 35,937 エントリ）を生成 |
| `batch_transfer_zip` | ZIP 内の PNG/JPEG を一括解析・色移植・検証し、加工済み PNG 群を新しい ZIP に再圧縮 |
| `list_presets` | `/volume/data/colordna` に保存された ColorDNA JSON / 設定 JSON 一覧を取得 |

## Subako デプロイ情報

- **Function**: `color-dna` (`01a2a221-88a7-7472-b536-0f83bd0692d9`)
- **Agent**: `color-dna` (`01a2a221-ddb5-7272-87e0-28211fee4979`)
- **Model Provider**: Subako (`01a17bc6-1f73-7460-92fd-dc9b270f1e4e` / `crow`)

## 開発・ビルド・検証・更新コマンド

```bash
npm run typecheck
npm run build
npm run pack
node scripts/acceptance-test.mjs

# Function 更新（Agent は version: latest なので新しい Session から即反映）
subako function push 01a2a221-88a7-7472-b536-0f83bd0692d9 color-dna.tar.gz

# Agent 設定更新
subako agent publish --config agent.json --model-provider 01a17bc6-1f73-7460-92fd-dc9b270f1e4e 01a2a221-ddb5-7272-87e0-28211fee4979
```
