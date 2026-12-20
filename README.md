# Azeroth Exchange

A locally hosted, open-source World of Warcraft® auction house charting web app.

AI-friendly development: point your coding agent at AGENTS.md. Releases are automatic on every push: the versioning rules live in AGENTS.md under "Versioning and releases".

## What it is

You run it on your own machine and browse the auction house like a market analyst:

- Candlestick charts of min, normal, and max prices for every auction house item.
- Classic category tree navigation: Weapons, Armor, Container, Consumable, Trade Goods, Projectile, Quiver, Recipe, Reagent, Miscellaneous, Keys, Quest Items.
- A page per item with its full price history.
- One market view at a time: a header picker over the enabled markets, watchlist stars with a favorites page, and top movers plus trend columns over your change window.
- A settings page for the download matrix (which markets poll), retention and purging, and the display timezone.

A Node server with SQLite storage keeps everything in one place: no external database, no cloud account. The app always runs locally with auto-start on boot. First target is the official Blizzard game World of Warcraft Forever; other game editions are possible later.

## Quickstart

1. Get the repository (clone it, or download the ZIP and uncompress it).
2. Run the start script: `start.cmd` on Windows, `start.sh` on POSIX (it installs dependencies on first run and starts the server).
3. Open <http://localhost:4780>.

The first run opens the setup wizard with step by step instructions for the free Blizzard API client; the site unlocks right after you configure it. The site opens on the US - Normal - Alliance market view by default (US Normal, both factions, is the default download plan; the header picker switches markets). Later changes (pair replacement, the download matrix, retention and purging, timezone, port) live in Settings, and the API credentials section is there too. The roadmap with the next tasks lives at [docs/ROADMAP.md](docs/ROADMAP.md): see it for where this is heading.

## Why candlesticks

Existing price tracker sites plot each item as a single line chart. A line hides the texture of the day: the spread between the lowest observed min price and the highest observed max price, and where the normal price sat around them. This app records min, normal, and max price snapshots per item, then renders them as open, high, low, close style candlesticks. One glance shows stability, wild swings, and trend reversals in a market.

The database, settings, caches, and logs all live in the local data directory (see [docs/running.md](docs/running.md)). The charting library is vendored into the repository, so the start script is the only command you need.

## Data sources

- Blizzard Battle.net API: auction house data, polled per enabled market on an hourly cadence (a market is one region, ruleset, and faction; US Normal, Alliance and Horde, is the default plan; the ruleset-based route family replaces connected realms for World of Warcraft Forever).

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

Phase 1 (v1 core) and the phase 2 daily-use batch are implemented and run locally: an Express server with server-rendered pages (home with category browse, top movers, and one-market views; favorites; item pages with candlesticks; settings; status), a SQLite snapshot store with five additive migrations, polling driven by the download matrix with an in-process scheduler (plan changes apply live), the JSON series and depth endpoints, watchlist stars stored in the browser with a favorites page, trend columns, and the settings retention, purge, and timezone controls. See the phase 1 status notes in [docs/plan.md](docs/plan.md) and operations details in [docs/running.md](docs/running.md).

## Roadmap

See [docs/ROADMAP.md](docs/ROADMAP.md) for where this is heading.

## Tech stack

Node.js, Express, EJS, SQLite, the vendored TradingView Lightweight Charts (Apache-2.0, see [docs/vendored-libs.md](docs/vendored-libs.md)), GNU AGPL-3.0.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

This project is licensed under the GNU Affero General Public License v3.0. See [LICENSE](LICENSE) for the full text. If you run a modified version of this software as a service that users interact with over a network, section 13 of the license requires you to offer those users the complete corresponding source code. Third-party notices are collected in docs/vendored-libs.md.
