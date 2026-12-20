# Azeroth Exchange

A locally hosted, open-source World of Warcraft auction house charting web app.

## What it is

You run it on your own machine and browse the auction house like a market analyst:

- Candlestick charts of min, normal, and max prices for every auction house item.
- Classic category tree navigation: Weapons, Armor, Container, Consumable, Trade Goods, Projectile, Quiver, Recipe, Reagent, Miscellaneous, Keys, Quest Items.
- A page per item with its full price history.
- A settings page for the server and data pipeline.

A Node server with SQLite storage keeps everything in one place: no external database, no cloud account. The app always runs locally with auto-start on boot. First target is the official Blizzard game World of Warcraft Forever; other game editions are possible later.

## Why candlesticks

Existing price tracker sites plot each item as a single line chart. A line hides the texture of the day: the spread between the lowest observed min price and the highest observed max price, and where the normal price sat around them. This app records min, normal, and max price snapshots per item, then renders them as open, high, low, close style candlesticks. One glance shows stability, wild swings, and trend reversals in a market.

## Data sources

- Blizzard Battle.net API: auction house data, polled per auction house on an hourly cadence.
- TradeSkillMaster public data: hourly item price CSVs served for free at public-data.tradeskillmaster.com.
- The two sources are merged, with Blizzard data preferred and TradeSkillMaster data as the fallback when a poll is unavailable.

Credit and thanks: Blizzard Entertainment for the public Battle.net API, and the TradeSkillMaster team for their public data service.

## Disclaimer

This is an unofficial fan project. It is not affiliated with, sponsored by, or endorsed by Blizzard Entertainment, and it is not affiliated with TradeSkillMaster. Price data is sourced from the public Blizzard Battle.net API and from public TradeSkillMaster data. The project is provided under the GNU AGPL-3.0; see the License section below.

## Status

Planning phase. The architecture plan lives in [docs/plan.md](docs/plan.md). Code is landing soon.

## Roadmap

- Data pipeline: TradeSkillMaster CSV poller, Blizzard auction house poller with token refresh.
- SQLite snapshot store keyed by auction house id and timestamp.
- Category tree UI.
- Candlestick item pages.
- Settings page.
- Background service for auto-start.

## Tech stack

Node.js, SQLite, GNU AGPL-3.0.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

This project is licensed under the GNU Affero General Public License v3.0. See [LICENSE](LICENSE) for the full text.
