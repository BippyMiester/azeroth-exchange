# Azeroth Exchange

A locally hosted, open-source World of Warcraft® auction house charting web app.

AI-friendly development: point your coding agent at AGENTS.md.

## What it is

You run it on your own machine and browse the auction house like a market analyst:

- Candlestick charts of min, normal, and max prices for every auction house item.
- Classic category tree navigation: Weapons, Armor, Container, Consumable, Trade Goods, Projectile, Quiver, Recipe, Reagent, Miscellaneous, Keys, Quest Items.
- A page per item with its full price history.
- A settings page for the server and data pipeline.

A Node server with SQLite storage keeps everything in one place: no external database, no cloud account. The app always runs locally with auto-start on boot. First target is the official Blizzard game World of Warcraft Forever; other game editions are possible later.

## Quickstart

1. Get the repository (clone it, or download the ZIP and uncompress it).
2. Run the start script: `start.cmd` on Windows, `start.sh` on POSIX (it installs dependencies on first run and starts the server).
3. Open <http://localhost:4780>.

The first run opens the setup wizard with step by step instructions for the free Blizzard API client; the site unlocks right after you configure it. Later changes (pair replacement, polling, port) live in Settings, and the API credentials section is there too. The roadmap with the next tasks lives at [docs/ROADMAP.md](docs/ROADMAP.md): see it for where this is heading.

## Why candlesticks

Existing price tracker sites plot each item as a single line chart. A line hides the texture of the day: the spread between the lowest observed min price and the highest observed max price, and where the normal price sat around them. This app records min, normal, and max price snapshots per item, then renders them as open, high, low, close style candlesticks. One glance shows stability, wild swings, and trend reversals in a market.

The database, settings, caches, and logs all live in the local data directory (see [docs/running.md](docs/running.md)). The charting library is vendored into the repository, so the start script is the only command you need.

## Data sources

- Blizzard Battle.net API: auction house data, polled per auction house on an hourly cadence (15 houses per ruleset, keyed by house id; the ruleset-based route family replaces connected realms for World of Warcraft Forever).

Credit and thanks: Blizzard Entertainment for the public Battle.net API.

## Credentials

The app manages its credentials itself and keeps them in the local data directory:

- First run gates the whole app behind the setup wizard, which carries the portal instructions and a test connection button; saving writes the pair into the gitignored data directory (and nowhere else).
- Precedence at runtime: the AZEROTH_CLIENT_ID and AZEROTH_CLIENT_SECRET environment values first, then the AZEROTH_CLIENT_ID_FILE and AZEROTH_CLIENT_SECRET_FILE path values, then the stored file. Environment values exist for automation; the setup wizard path is the normal one.
- The settings page shows whether the pair is Configured, the client id, and where the pair comes from; the secret is never displayed again, only replaceable.
- Create the client for free at the Battle.net community developer portal (develop.battle.net, API Access). Nothing is uploaded anywhere by this app.

## Disclaimer

This is an unofficial fan project. It is not affiliated with, sponsored by, or endorsed by Blizzard Entertainment. Price data is sourced from the public Blizzard Battle.net API. World of Warcraft and Warcraft are trademarks or registered trademarks of Blizzard Entertainment, Inc., in the U.S. and/or other countries. This project has no connection to any other project or addon that uses a similar name, including the Azeroth Exchange addon on CurseForge. The project does not distribute any official game assets or logos. The project is provided under the GNU AGPL-3.0; see the License section below.

## Status

Phase 1 (v1 core) is implemented and runs locally: Express server with server-rendered pages (home with category browse, item pages with candlesticks, settings, status), SQLite snapshot store, three additive migrations, hourly house polling with an in-process scheduler, and the JSON series endpoint for chart data. See the phase 1 status notes in [docs/plan.md](docs/plan.md) and operations details in [docs/running.md](docs/running.md).

## Roadmap

See [docs/ROADMAP.md](docs/ROADMAP.md) for where this is heading.

## Tech stack

Node.js, Express, EJS, SQLite, the vendored TradingView Lightweight Charts (Apache-2.0, see [docs/vendored-libs.md](docs/vendored-libs.md)), GNU AGPL-3.0.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

This project is licensed under the GNU Affero General Public License v3.0. See [LICENSE](LICENSE) for the full text. If you run a modified version of this software as a service that users interact with over a network, section 13 of the license requires you to offer those users the complete corresponding source code. Third-party notices are collected in docs/vendored-libs.md.
