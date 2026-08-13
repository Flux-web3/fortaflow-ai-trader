# Forta Intelligence Hub

You are building FortaFlow, an AI-powered trading strategy research, backtesting, and strategy intelligence platform.



I am attaching the FortaFlow UI/UX design exported from Google Stitch. This design is the primary visual source of truth for the application.



Your first task is to carefully inspect and understand the attached design before implementing anything.



1. PRODUCT VISION



FortaFlow helps traders:



- Document trading strategies using structured logic

- Build strategies with AI using natural language

- Convert strategy ideas into structured IF / AND / THEN conditions

- Backtest strategies against historical market data

- Analyze strategy performance statistically

- Compare multiple strategies and backtests

- Understand a strategy's statistical DNA

- Create alerts from strategy conditions

- Detect when live market conditions match a strategy

- Automatically document and journal trading activity

- Use AI to continuously analyze and improve strategies



The product should feel like a professional trading research and strategy intelligence platform, not a generic trading dashboard.



The core experience is:



Strategy Idea → AI Strategy Builder → Structured Strategy → Backtest → Statistical Analysis → Strategy Comparison → Alerts → Journal → Continuous Improvement



---



2. DESIGN SOURCE OF TRUTH



The attached Stitch export contains the intended FortaFlow interface.



Before writing substantial code:



1. Inspect all relevant screens and design files.

2. Identify the existing navigation structure.

3. Identify reusable components.

4. Identify typography, spacing, colors, borders, cards, buttons, inputs, charts, tables, navigation patterns, and responsive behavior.

5. Identify the relationships between screens.

6. Identify which screens belong to desktop and mobile experiences.

7. Preserve the visual hierarchy and interaction patterns from the design.



IMPORTANT



Do NOT redesign the product from scratch.



Do NOT replace the Stitch design with a generic SaaS template.



Do NOT simplify the UI merely because it is easier to implement.



Do NOT invent a different navigation structure when the design already establishes one.



The implementation should be a faithful, production-quality translation of the supplied Stitch design.



Where the design is ambiguous, choose the solution that best preserves the established FortaFlow design language and product logic.



---



3. PRODUCT ARCHITECTURE



The application should be structured around these primary product areas:



- Authentication

- Onboarding

- Dashboard / Command Center

- Strategies

- AI Strategy Builder

- Backtesting

- Strategy Comparison

- Alerts

- Journal

- Analytics

- Settings

- Forta AI / AI assistance



The architecture should allow these areas to evolve independently without creating tightly coupled code.



Use reusable components and shared design primitives wherever possible.



---



4. PRIMARY USER FLOW



The canonical first-time-user flow is:



Authentication

↓

Welcome / Onboarding

↓

User chooses:



Build First Strategy



or



Skip for Now



Build First Strategy



Welcome

→ AI Strategy Builder

→ Build Strategy

→ Strategy Preview / Structured Conditions

→ Backtest Strategy

→ Backtest Results

→ Strategy Analysis



Skip for Now



Welcome

→ Dashboard / Command Center



The user must be able to return to strategy creation later through the Strategies section.



---



5. AUTHENTICATION



Implement the authentication experience shown in the supplied design.



The intended authentication methods include:



- Email

- Google

- Apple



Authentication should be structured so it can later connect cleanly to a real authentication provider.



Do not hard-code authentication state into individual pages.



Create a proper application-level auth state.



For the initial MVP, mock authentication is acceptable if the backend/authentication service has not yet been connected, but the architecture must make replacing the mock layer with real authentication straightforward.



---



6. DASHBOARD / COMMAND CENTER



The primary authenticated experience should be the FortaFlow Command Center shown in the design.



The dashboard should provide a high-level view of:



- Strategy performance

- Recent strategies

- Recent backtests

- Active alerts

- Trading/strategy statistics

- AI insights

- Recent journal activity

- Important actions requiring user attention



The dashboard should not feel like a generic financial portfolio dashboard.



It should communicate:



«"This is where I understand, test, monitor and improve my trading strategies."»



---



7. STRATEGY LIBRARY



Create the Strategies experience based on the supplied design.



Users should be able to:



- View existing strategies

- Search strategies

- Filter strategies

- Open a strategy

- Create a new strategy

- Duplicate a strategy

- Edit a strategy

- View strategy versions

- Run a backtest

- Compare strategies

- Create alerts from a strategy



The primary CTA should be:



+ New Strategy



This should open the AI Strategy Builder.



---



8. AI STRATEGY BUILDER



The AI Strategy Builder is one of the most important parts of FortaFlow.



The user should be able to describe a trading strategy naturally.



Example:



«"Buy BTC when price breaks above the previous day's high, RSI is above 55, and volume is at least 20% above the 20-period average."»



FortaFlow should conceptually transform this into structured strategy logic.



The strategy representation should support:



IF



conditions



AND / OR



logic



THEN



actions



The builder should support structured conditions such as:



- Asset

- Timeframe

- Price

- Indicators

- Market structure

- Volume

- Volatility

- Sessions

- Entry conditions

- Exit conditions

- Stop loss

- Take profit

- Position sizing

- Risk parameters



The AI should eventually be capable of converting natural-language strategy descriptions into these structured components.



For the initial implementation, the AI interaction may be mocked, but the UI and data model should be designed so a real AI service can later be connected.



---



9. STRATEGY DATA MODEL



Do not treat strategies as simple text documents.



Create a structured strategy model capable of representing:



- Strategy ID

- Name

- Description

- Market / asset

- Timeframe

- Entry conditions

- Exit conditions

- Risk rules

- Position sizing

- Stop loss

- Take profit

- Filters

- Created date

- Updated date

- Version

- Status

- Tags

- Backtest history

- Alert configuration



Conditions should be represented as structured data rather than hard-coded UI text.



This is important because the same strategy definition will eventually power:



- Backtesting

- Alerts

- Strategy analysis

- Journaling

- AI analysis



---



10. BACKTESTING



Implement the Backtest experience shown in the Stitch design.



Users should be able to:



- Select a strategy

- Select market / asset

- Select timeframe

- Select historical period

- Configure relevant backtest parameters

- Run a backtest

- View results

- Run another backtest

- Compare results



For the initial MVP, use realistic mock data where a real historical market-data engine is not yet connected.



However, structure the application so the mock backtesting service can later be replaced by a real backtesting engine/API.



---



11. BACKTEST RESULTS



Backtest Results should provide meaningful trading statistics.



The interface should support metrics such as:



- Total trades

- Win rate

- Profit factor

- Net return

- Average R

- Average win

- Average loss

- Maximum drawdown

- Maximum losing streak

- Maximum winning streak

- Expectancy

- Risk/reward

- Equity curve

- Trade distribution



The results should be visually aligned with the supplied Stitch design.



Do not invent random metrics simply to fill empty space.



---



12. STRATEGY INTELLIGENCE / STATISTICAL DNA



FortaFlow should eventually analyze a strategy beyond simple profitability.



The Strategy Intelligence layer should be capable of identifying:



- Strengths

- Weaknesses

- Market conditions where the strategy performs best

- Market conditions where it performs poorly

- Best-performing sessions

- Best-performing timeframes

- Volatility relationships

- Winning/losing streak behavior

- Drawdown behavior

- Trade frequency

- Consistency

- Sensitivity to parameter changes



This should eventually become the strategy's Statistical DNA.



For the initial implementation, realistic mock analytical results are acceptable.



---



13. STRATEGY COMPARISON



Strategy Comparison is a primary experience.



Users should be able to compare multiple strategies or backtests using multiple metrics.



Comparison should support metrics such as:



- Return

- Win rate

- Profit factor

- Drawdown

- Expectancy

- Number of trades

- Losing streak

- Winning streak

- Consistency



The comparison interface should make it easy to determine:



«"Which strategy is actually more robust?"»



rather than simply:



«"Which strategy made more money?"»



---



14. ALERTS



FortaFlow should eventually allow users to convert strategy conditions into live alerts.



Users should be able to create alerts from:



- Existing strategies

- AI-generated conditions

- Manually defined conditions



The architecture should support:



Natural Language → Structured Conditions → Alert



Example:



«"Alert me whenever BTC breaks yesterday's high while RSI is above 55."»



The alert engine should eventually monitor market conditions and notify the user when conditions are satisfied.



For the initial MVP, implement the interface and data structure using mock alert states.



---



15. JOURNAL



The Journal experience should eventually support automatic and manual trade documentation.



The system should be designed to connect:



Strategy → Alert → Trade → Journal Entry → Analysis



Journal entries should eventually contain:



- Strategy used

- Entry

- Exit

- Position size

- Risk

- Result

- Screenshots

- Notes

- Market conditions

- AI analysis



Do not build a completely disconnected journal system.



It should be connected conceptually to the strategy system.



---



16. FORTA AI



Forta AI is the intelligence layer across the product.



It should eventually be able to:



- Help create strategies

- Explain strategy conditions

- Analyze backtests

- Identify weaknesses

- Suggest improvements

- Compare strategies

- Explain statistical behavior

- Analyze journal entries

- Detect recurring trading patterns

- Suggest strategy tests



Important:



Forta AI should be contextual.



For example, when viewing Backtest Results, AI should understand that the user is looking at that specific strategy and that specific backtest.



The UI should support contextual actions such as:



Test This Change



rather than generic AI chat everywhere.



---



17. STRATEGY VERSIONING



Strategies must support versioning.



When a user changes a strategy, do not simply overwrite the previous strategy definition.



Create a new strategy version.



The architecture should eventually allow users to understand:



Version 1

→ Version 2

→ Version 3

→ Version 4



and compare the performance of those versions.



This is important for AI-assisted strategy optimization.



---



18. RESPONSIVE DESIGN



The attached Stitch export includes desktop and mobile-oriented designs.



Build the application responsively.



Desktop and mobile should NOT simply be the same layout squeezed into a smaller viewport.



Respect the mobile designs where provided.



Pay particular attention to:



- Navigation

- Bottom navigation where applicable

- Cards

- Tables

- Charts

- Strategy conditions

- Builder interactions

- Backtest results

- Modals

- Drawers

- AI interactions



The mobile experience should feel intentionally designed rather than compressed.



---



19. TECHNICAL IMPLEMENTATION



Use a modern production-quality frontend architecture.



Prioritize:



- Reusable components

- Clean component hierarchy

- Typed data models

- Centralized state where appropriate

- Reusable UI primitives

- Consistent design tokens

- Responsive layouts

- Maintainable routing

- Separation between UI and business logic

- Service abstractions for APIs

- Mock services that can later be replaced by real services



Do not create one giant component containing the entire application.



---



20. MOCK DATA



Where backend functionality is not yet available, create realistic mock data.



Mock data should look like real FortaFlow data.



Avoid obvious placeholder text such as:



"Lorem ipsum"



"Test Strategy"



"Sample Data"



Use realistic strategy names, metrics, backtest results, alerts and journal entries.



Keep mock data centralized so it can easily be replaced with real API responses later.



---



21. BACKEND READINESS



Do not prematurely build complicated backend infrastructure if it is not required for the current implementation.



However, structure the frontend around clear service boundaries.



For example:



- authService

- strategyService

- backtestService

- alertService

- journalService

- analyticsService

- aiService



These can initially return mock data.



Later they can be connected to:



- Authentication

- Database

- Market data APIs

- Backtesting engine

- AI models

- Notification infrastructure



without rewriting the UI.



---



22. DESIGN QUALITY BAR



The final application should feel:



- Premium

- Technical

- Modern

- Data-driven

- Professional

- Trustworthy

- Fast

- Focused



Avoid:



- Generic SaaS layouts

- Excessive gradients

- Unnecessary animations

- Oversized empty areas

- Generic AI chatbot interfaces

- Cluttered dashboards

- Inconsistent spacing

- Inconsistent typography

- Random icons

- Unnecessary UI elements



Follow the supplied Stitch design closely.



---



23. IMPORTANT IMPLEMENTATION RULE



Do not attempt to build every advanced FortaFlow capability at full production depth immediately.



The first implementation should establish the complete product shell and core user flows.



Prioritize:



1. Authentication

2. Onboarding

3. Dashboard

4. Strategy Library

5. AI Strategy Builder

6. Strategy data model

7. Backtesting flow

8. Backtest Results

9. Strategy Comparison

10. Alerts

11. Journal

12. Analytics

13. Settings

14. Responsive mobile experience



Advanced AI intelligence, real market-data ingestion, live alert infrastructure and production-grade backtesting can be connected incrementally.



---



24. BEFORE CODING



First inspect the attached Stitch files and determine:



- What screens exist

- Which screens are desktop

- Which screens are mobile

- Which components repeat

- Which screens connect to each other

- What the intended navigation is

- What can be implemented as reusable components

- What requires mock data

- What requires future backend services



Then implement the application based on that understanding.



Do not ask me to manually describe screens that are already present in the attached design.



Use the attached Stitch design as the primary visual reference.



---



25. FINAL GOAL



Build FortaFlow as a coherent product, not a collection of disconnected screens.



Every major screen should connect logically to the next.



The central product loop must remain clear:



Create Strategy

→ Structure Strategy

→ Backtest

→ Analyze

→ Compare

→ Monitor

→ Journal

→ Improve



Start by inspecting the attached Stitch design and establishing the application foundation and routing architecture before implementing the detailed screens.

This project was built with [Lovable](https://lovable.dev).

**Live app**: https://fortaflow-ai-trader.lovable.app

## Build with Lovable

Continue developing this project in the [Lovable editor](https://lovable.dev/projects/b073a798-f39b-405c-a40d-4fee3ad96788).

- **Ship faster**: describe what you want to build and Lovable handles the code.
- **Stay in sync**: every change made in Lovable is committed straight to this repository.
- **Full ownership**: this code is yours. Push to `main` on GitHub and your changes sync back into Lovable, ready for your next prompt.

## Development

Prefer working locally? You need Node.js and npm — [install with nvm](https://github.com/nvm-sh/nvm#installing-and-updating).

```sh
git clone <this-repository-url>
cd <repository-name>
npm i
npm run dev
```
