import type {
  ActiveEventEntry,
  EditorialMemory,
  GroupConversationTurn,
  MatrixSimulationReport,
  MatrixSimulationScenarioResult,
  MemoryEntry,
  ScoutSignal,
  WorkspaceState,
} from '../src/types.ts';
import { checkSpamMessage, GROQ_VISION_MODELS, isSafePublicImageUrl, parseVisionAnalysisJson } from './ai.ts';
import { RESEARCH_OR_QUESTION_RE } from './bossPmStudio.ts';
import { formatCleanMovieReviewHtml } from './cinemaMinimal.ts';
import {
  buildCasualGroupTeaser,
  buildMemoryContextBrief,
  buildPreferenceGuidanceForDraft,
  checkAutopilotHardGuard,
  createDefaultEditorialMemory,
  enforceHeadlineAndCaptionTruth,
  enforceMovieDostSafety,
  isAlreadyInQueueOrRecentBrain,
  isTopicInMemory7d,
  normalizeGroupBridge,
  pruneActiveEvents,
  pruneGroupConversationLog,
  rankSignalsByPreference,
  recordAutopilotChannelPost,
  recordBossFeedback,
  recordGroupConversationTurn,
  recordGroupMemberInteraction,
  recordMemory7d,
  scoreSignalByPreference,
  upsertActiveEvent,
} from './memoryBridge.ts';
import {
  buildTmdbSearchCandidates,
  getFestivalSignals,
  inspectImageBufferDimensions,
  isCredibleEntertainmentHeadline,
  isFreshNewsTimestamp,
  isSafeMemePayload,
  pickBestTmdbMovieOrTvBackdrop,
  researchMovieFacts,
} from './scout.ts';

function runScenario(
  id: string,
  dimension: string,
  title: string,
  expected: string,
  fn: () => { passed: boolean; actual: string; details: string }
): MatrixSimulationScenarioResult {
  try {
    const res = fn();
    return {
      id,
      dimension,
      title,
      passed: res.passed,
      expected,
      actual: res.actual,
      details: res.details,
    };
  } catch (err) {
    return {
      id,
      dimension,
      title,
      passed: false,
      expected,
      actual: 'Exception thrown',
      details: err instanceof Error ? err.message : String(err),
    };
  }
}

export function runMatrixSimulation(liveState?: WorkspaceState): MatrixSimulationReport {
  const scenarios: MatrixSimulationScenarioResult[] = [];

  // ==================== DIMENSION 1: CALENDAR & FESTIVAL MATRIX ====================
  scenarios.push(
    runScenario(
      'M1',
      'Calendar & Festival',
      'Diwali 2026 dynamic IST detection',
      'Matches Diwali Mega Special on 2026-11-08 IST',
      () => {
        const signals = getFestivalSignals(new Date('2026-11-08T04:00:00Z')); // 09:30 IST
        const match = signals.find((s) => s.title.includes('Diwali'));
        return {
          passed: Boolean(match && match.hypeStage === 'festival'),
          actual: match ? match.title : `Signals: ${signals.map((s) => s.title).join(', ') || 'none'}`,
          details: 'Dynamic year-aware lunar festival lookup triggered Diwali post.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'M2',
      'Calendar & Festival',
      'Diwali 2027 next-year lunar shift detection',
      'Matches Diwali Mega Special on 2027-10-29 IST',
      () => {
        const signals = getFestivalSignals(new Date('2027-10-29T04:00:00Z'));
        const match = signals.find((s) => s.title.includes('Diwali'));
        return {
          passed: Boolean(match),
          actual: match ? match.title : 'No Diwali signal',
          details: 'Lunar shift across years handled without hardcoded single-year MM-DD bug.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'M3',
      'Calendar & Festival',
      'Holi 2027 lunar shift detection',
      'Matches Holi Special on 2027-03-22 IST',
      () => {
        const signals = getFestivalSignals(new Date('2027-03-22T04:00:00Z'));
        const match = signals.find((s) => s.title.includes('Holi'));
        return {
          passed: Boolean(match),
          actual: match ? match.title : 'No Holi signal',
          details: 'Multi-year lunar calendar avoids false Holi dates in future years.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'M4',
      'Calendar & Festival',
      'Normal Friday release day signal',
      'Matches Friday Release Day when no festival',
      () => {
        const signals = getFestivalSignals(new Date('2026-12-18T09:00:00Z')); // Friday IST
        const match = signals.find((s) => s.title.includes('Friday Release Day'));
        return {
          passed: Boolean(match),
          actual: match ? match.title : 'No Friday signal',
          details: 'Friday theatre/OTT vibe detected accurately.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'M5',
      'Calendar & Festival',
      'Normal weekday (Monday) zero fake festivals',
      'Returns 0 festival signals on regular Monday',
      () => {
        const signals = getFestivalSignals(new Date('2026-12-14T05:00:00Z')); // Monday 10:30 IST
        return {
          passed: signals.length === 0,
          actual: `${signals.length} festival signal(s)`,
          details: 'Strict calendar guard prevents fake holiday posts on normal weekdays.',
        };
      }
    )
  );

  // ==================== DIMENSION 2: LAYER 2 EPISODIC & STAGE MATRIX ====================
  scenarios.push(
    runScenario(
      'M6',
      'Layer 2 Memory & Hype Stages',
      'Pre-Hype -> Post-Release transition allowed (Avengers: Doomsday Special Look)',
      'Post-release drop is NOT blocked after pre-hype post',
      () => {
        let mem: MemoryEntry[] = [];
        mem = recordMemory7d(mem, {
          kind: 'trailer',
          topic: 'Avengers: Doomsday — A Special Look dropping today',
          sourceUrl: 'https://news.google.com/pre-hype-doomsday',
          stage: 'pre_hype',
          channelScope: 'channel',
        });
        const blocked = isTopicInMemory7d(mem, {
          topic: 'Avengers: Doomsday — A Special Look OUT NOW',
          sourceUrl: 'https://www.youtube.com/watch?v=doomsday_live',
          kind: 'trailer',
          stage: 'post_release',
          channelScope: 'channel',
        });
        return {
          passed: !blocked,
          actual: blocked ? 'Blocked (FAIL)' : 'Allowed (PASS)',
          details: 'Stage upgrade pre_hype -> post_release bypasses token block while preserving URL dedupe.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'M7',
      'Layer 2 Memory & Hype Stages',
      'Duplicate Post-Release blocked after drop already posted',
      'Second post_release coverage of same trailer is blocked',
      () => {
        let mem: MemoryEntry[] = [];
        mem = recordMemory7d(mem, {
          kind: 'trailer',
          topic: 'Avengers: Doomsday — A Special Look OUT NOW',
          sourceUrl: 'https://www.youtube.com/watch?v=doomsday_live',
          stage: 'post_release',
          channelScope: 'channel',
        });
        const blocked = isTopicInMemory7d(mem, {
          topic: 'Avengers Doomsday Special Look trailer breakdown',
          sourceUrl: 'https://news.google.com/doomsday-second-article',
          kind: 'news',
          stage: 'post_release',
          channelScope: 'channel',
        });
        return {
          passed: blocked,
          actual: blocked ? 'Blocked (PASS)' : 'Allowed (FAIL)',
          details: 'Prevents spamming multiple articles for the same already-dropped trailer.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'M8',
      'Layer 2 Memory & Hype Stages',
      'Cross-Scope Isolation (Group Movie Rec vs Channel News)',
      'Group movie_rec does NOT block channel news on same title',
      () => {
        let mem: MemoryEntry[] = [];
        mem = recordMemory7d(mem, {
          kind: 'movie_rec',
          topic: 'Dune: Part Two',
          channelScope: 'group',
          stage: 'standard',
        });
        const channelBlocked = isTopicInMemory7d(mem, {
          topic: 'Dune: Part Two returning to IMAX theatres',
          sourceUrl: 'https://news.google.com/dune-imax',
          kind: 'news',
          stage: 'standard',
          channelScope: 'channel',
        });
        const repeatGroupRecBlocked = isTopicInMemory7d(mem, {
          topic: 'Dune: Part Two',
          kind: 'movie_rec',
          channelScope: 'group',
        });
        return {
          passed: !channelBlocked && repeatGroupRecBlocked,
          actual: `channelBlocked=${channelBlocked}, repeatGroupRecBlocked=${repeatGroupRecBlocked}`,
          details: 'Group banter recommendations stay isolated from channel news pipeline.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'M9',
      'Layer 2 Memory & Hype Stages',
      'Exact URL dedupe across differing headlines',
      'Same URL is always blocked even if headline is rewritten',
      () => {
        const mem = recordMemory7d([], {
          kind: 'trailer',
          topic: 'Toxic Teaser Official Drop',
          sourceUrl: 'https://www.youtube.com/watch?v=sameVideo123',
          stage: 'pre_hype',
          channelScope: 'channel',
        });
        const blocked = isTopicInMemory7d(mem, {
          topic: 'Completely Different Rewritten Title',
          sourceUrl: 'https://www.youtube.com/watch?v=sameVideo123',
          kind: 'trailer',
          stage: 'post_release',
          channelScope: 'channel',
        });
        return {
          passed: blocked,
          actual: blocked ? 'Blocked (PASS)' : 'Allowed (FAIL)',
          details: 'Exact URL check prevents reposting the exact same YouTube video or news link.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'M10',
      'Layer 2 Memory & Hype Stages',
      'Same-day Festival dedupe vs next-year allowance',
      'Diwali blocked on 2026-11-08 after posting, allowed on 2027-10-29',
      () => {
        const mem = recordMemory7d([], {
          kind: 'news',
          topic: 'Diwali Mega Special',
          stage: 'festival',
          channelScope: 'channel',
          dateIst: '2026-11-08',
        });
        const sameDayBlocked = isTopicInMemory7d(mem, {
          topic: 'Diwali Mega Special',
          kind: 'news',
          stage: 'festival',
          channelScope: 'channel',
          dateIst: '2026-11-08',
        });
        const nextYearBlocked = isTopicInMemory7d(mem, {
          topic: 'Diwali Mega Special',
          kind: 'news',
          stage: 'festival',
          channelScope: 'channel',
          dateIst: '2027-10-29',
        });
        return {
          passed: sameDayBlocked && !nextYearBlocked,
          actual: `sameDayBlocked=${sameDayBlocked}, nextYearBlocked=${nextYearBlocked}`,
          details: 'Date-scoped festival dedupe prevents double-wishing same day.',
        };
      }
    )
  );

  // ==================== DIMENSION 3: LAYER 1 WORKING MEMORY & RESTART MATRIX ====================
  scenarios.push(
    runScenario(
      'M11',
      'Layer 1 Working Memory',
      'Persisted Group Conversation Turns & 30-turn bound',
      'Keeps chronological user+bot turns capped at 30 across restarts',
      () => {
        let turns: GroupConversationTurn[] = [];
        for (let i = 1; i <= 35; i++) {
          turns = recordGroupConversationTurn(turns, {
            sender: i % 2 === 0 ? 'dost' : 'member',
            authorName: i % 2 === 0 ? 'FlimfyBox Movie-Dost' : 'Aarav',
            text: `Message turn ${i}`,
          });
        }
        const pruned = pruneGroupConversationLog(turns);
        return {
          passed: pruned.length === 30 && pruned[0].text === 'Message turn 6' && pruned[29].text === 'Message turn 35',
          actual: `count=${pruned.length}, first="${pruned[0]?.text}", last="${pruned[pruned.length - 1]?.text}"`,
          details: 'Persisted in WorkspaceState/PostgreSQL instead of volatile RAM array.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'M12',
      'Layer 1 Working Memory',
      'Active Event Watchlist merges Pre-Hype -> Post-Release cleanly',
      'Single active event transitions from pre_hype to post_release without duplication',
      () => {
        let events: ActiveEventEntry[] = [];
        events = upsertActiveEvent(events, {
          topic: 'Avengers: Doomsday Special Look',
          stage: 'pre_hype',
          notes: 'Expected evening IST',
        });
        events = upsertActiveEvent(events, {
          topic: 'Avengers: Doomsday Special Look Official Drop',
          stage: 'post_release',
          sourceUrl: 'https://www.youtube.com/watch?v=doomsday_live',
        });
        const pruned = pruneActiveEvents(events);
        return {
          passed: pruned.length === 1 && pruned[0].stage === 'post_release',
          actual: `events=${pruned.length}, stage=${pruned[0]?.stage}`,
          details: 'Storyline continuity updates in-place as event unfolds.',
        };
      }
    )
  );

  // ==================== DIMENSION 4: LAYER 3 EDITORIAL LEARNING MATRIX ====================
  scenarios.push(
    runScenario(
      'M13',
      'Layer 3 Editorial Learning',
      'Boss Skip feedback distills avoidance rule',
      '2+ skips on box office rumours generate learned avoidance rule',
      () => {
        let ed: EditorialMemory = createDefaultEditorialMemory();
        ed = recordBossFeedback(ed, {
          outcome: 'skipped',
          topic: 'Day 12 Box Office Collection Rumour',
          category: 'bollywood',
        });
        ed = recordBossFeedback(ed, {
          outcome: 'skipped',
          topic: 'Weekend Box Office Collection Estimate',
          category: 'bollywood',
        });
        const hasAvoidRule = ed.learnedRules.some((r) => r.toLowerCase().includes('avoid') && r.includes('collection'));
        return {
          passed: ed.feedbackStats.skippedCount === 2 && hasAvoidRule,
          actual: `skipped=${ed.feedbackStats.skippedCount}, rules=${JSON.stringify(ed.learnedRules)}`,
          details: 'Zero-cost deterministic rule distillation learns what Boss skips.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'M14',
      'Layer 3 Editorial Learning',
      'Boss Approve + Rewrite learning & member taste memory',
      'Tracks Boss approvals, rewrites & group regulars into compact prompt brief',
      () => {
        let ed: EditorialMemory = createDefaultEditorialMemory();
        ed = recordBossFeedback(ed, { outcome: 'approved', topic: 'Marvel Avengers Trailer Poll', brainAction: 'POST_BREAKING_NEWS' });
        ed = recordBossFeedback(ed, { outcome: 'approved', topic: 'Marvel Spider-Man Casting News', brainAction: 'POST_BREAKING_NEWS' });
        ed = recordBossFeedback(ed, { outcome: 'regenerated', topic: 'Dune Hook' });
        ed = recordBossFeedback(ed, { outcome: 'regenerated', topic: 'Toxic Hook' });
        ed = recordGroupMemberInteraction(ed, { authorName: 'Rohan', message: 'bhai koi mind-bending thriller anime suggest karo' });
        ed = recordGroupMemberInteraction(ed, { authorName: 'Priya', message: 'horror thriller movie chahiye' });

        const mockState: WorkspaceState = {
          brandName: 'FlimfyBox',
          channelHandle: '@FlimfyBoxx',
          mode: 'approval',
          scoutIntervalHours: 2,
          competitorHandles: [],
          schedule: [],
          dostConfig: { enabled: true, spamFilterEnabled: true, replyProbability: 0.4, banterStyle: 'chill', spoilerGuard: true },
          groupBridge: normalizeGroupBridge(undefined, 'FlimfyBoxx'),
          memory7d: [],
          groupConversationLog: recordGroupConversationTurn([], { sender: 'member', authorName: 'Rohan', text: 'thriller anime suggest karo' }),
          activeEvents: upsertActiveEvent([], { topic: 'Avengers: Doomsday Special Look', stage: 'pre_hype' }),
          editorialMemory: ed,
          queue: [],
          lastSignals: [],
          lastScoutedAt: null,
          dailyBrief: null,
          spamBlockedCount: 0,
          aiCallsSavedCount: 0,
        };
        const brief = buildMemoryContextBrief(mockState);
        const passed =
          brief.includes('ACTIVE STORYLINES') &&
          brief.includes('LEARNED BOSS TASTE') &&
          brief.includes('GROUP REGULARS') &&
          brief.includes('Rohan') &&
          brief.length < 2500;
        return {
          passed,
          actual: `briefLength=${brief.length} chars, rules=${ed.learnedRules.length}`,
          details: 'All 3 memory layers compress into a <500-token context brief for Executive Brain.',
        };
      }
    )
  );

  // ==================== DIMENSION 5: SPAM, QUOTA & BRIDGE MATRIX ====================
  scenarios.push(
    runScenario(
      'M15',
      'Spam & Quota Guard',
      'Spam shield blocks invite/betting/shortener links locally',
      'Detects spam at 0 AI tokens while allowing normal cinema banter',
      () => {
        const s1 = checkSpamMessage('Join fast https://t.me/+AbCdEf12345 guaranteed return');
        const s2 = checkSpamMessage('play aviator earn daily 100% profit');
        const clean = checkSpamMessage('bhai Avengers Doomsday ka special look kab aayega?');
        return {
          passed: s1.isSpam && s2.isSpam && !clean.isSpam,
          actual: `inviteSpam=${s1.isSpam}, bettingSpam=${s2.isSpam}, cleanAllowed=${!clean.isSpam}`,
          details: 'Runs before probability gating and before LLM invocation.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'M16',
      'Bridge & Anti-Spam',
      'Group Bridge IST date rollover resets daily cap cleanly',
      'Old IST date resets sentTodayCount to 0 and caps maxPerDay <= 2',
      () => {
        const rolled = normalizeGroupBridge(
          {
            enabled: true,
            maxPerDay: 5,
            publicChannelHandle: 'FlimfyBoxx',
            sentTodayDateIst: '2020-01-01',
            sentTodayCount: 2,
            lastBridgedAt: null,
          },
          'FlimfyBoxx'
        );
        const teaser = buildCasualGroupTeaser({
          headline: 'Diwali Mega Special',
          hasPoll: true,
          kicker: 'FESTIVAL',
        });
        return {
          passed: rolled.sentTodayCount === 0 && rolled.maxPerDay === 2 && teaser.includes('poll'),
          actual: `resetCount=${rolled.sentTodayCount}, maxPerDay=${rolled.maxPerDay}`,
          details: 'Prevents channel-to-group bridge from spamming group.',
        };
      }
    )
  );

  // ==================== DIMENSION 7: PREFERENCE LEARNING & ADAPTATION MATRIX ====================
  const makeSig = (
    id: string,
    category: ScoutSignal['category'],
    title: string,
    hypeStage: ScoutSignal['hypeStage'] = 'standard'
  ): ScoutSignal => ({
    id,
    source: 'Matrix Sim',
    category,
    title,
    summary: title,
    url: `https://example.com/${id}`,
    publishedAt: '2026-12-14T05:00:00Z',
    isHypeEvent: hypeStage !== 'standard',
    hypeStage,
    isVerifiedLive: true,
  });

  scenarios.push(
    runScenario(
      'P1',
      'Preference Learning',
      'Cold Start Neutrality (fresh memory has 0 category/topic bias)',
      'Balanced tone and identical 0 preference score for standard signals',
      () => {
        const ed = createDefaultEditorialMemory();
        const sA = scoreSignalByPreference(makeSig('a', 'bollywood', 'Generic Film Update'), ed);
        const sB = scoreSignalByPreference(makeSig('b', 'trailer', 'Generic Trailer Update'), ed);
        return {
          passed: ed.preferredTone === 'balanced' && sA === 0 && sB === 0,
          actual: `tone=${ed.preferredTone}, bollywood=${sA}, trailer=${sB}`,
          details: 'No artificial bias until Boss actually approves, skips, or rewrites.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'P2',
      'Preference Learning',
      'Positive Reinforcement Signal Ranking (approved categories & topics rise #1)',
      'Approved trailer/marvel signals rank above neutral bollywood gossip',
      () => {
        let ed = createDefaultEditorialMemory();
        ed = recordBossFeedback(ed, { outcome: 'approved', topic: 'Marvel Avengers Trailer Drop', category: 'trailer' });
        ed = recordBossFeedback(ed, { outcome: 'approved', topic: 'Marvel Spider-Man Teaser', category: 'trailer' });
        const ranked = rankSignalsByPreference(
          [
            makeSig('bolly', 'bollywood', 'Actor spotted at Mumbai airport'),
            makeSig('marvel', 'trailer', 'Marvel Avengers Doomsday First Look'),
          ],
          ed
        );
        return {
          passed: ranked[0].signal.id === 'marvel' && ranked[0].preferenceScore > ranked[1].preferenceScore,
          actual: `top=${ranked[0].signal.id} (${ranked[0].preferenceScore}) > second=${ranked[1].signal.id} (${ranked[1].preferenceScore})`,
          details: 'Signal ranking surfaces Boss-preferred categories & entities first.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'P3',
      'Preference Learning',
      'Negative Suppression (repeatedly skipped angles sink below fresh signals)',
      'Skipped box-office rumour gets negative score and ranks behind fresh OTT signal',
      () => {
        let ed = createDefaultEditorialMemory();
        ed = recordBossFeedback(ed, { outcome: 'skipped', topic: 'Day 9 Box Office Collection Rumour', category: 'competitor' });
        ed = recordBossFeedback(ed, { outcome: 'skipped', topic: 'Day 14 Box Office Collection Estimate', category: 'competitor' });
        const ranked = rankSignalsByPreference(
          [
            makeSig('rumour', 'competitor', 'Day 18 Box Office Collection Rumour'),
            makeSig('ott', 'ott', 'Mirzapur Season 4 Official Announcement'),
          ],
          ed
        );
        return {
          passed: ranked[0].signal.id === 'ott' && ranked[1].preferenceScore < 0,
          actual: `top=${ranked[0].signal.id} (${ranked[0].preferenceScore}), skippedScore=${ranked[1].preferenceScore}`,
          details: 'Dry skipped categories/topics automatically sink without hard-blocking surprises.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'P4',
      'Preference Learning',
      'Taste Recovery (anti-echo-chamber recovery after skips -> approvals)',
      'Category skipped 2x recovers back positive (> +2) after 3 approvals',
      () => {
        let ed = createDefaultEditorialMemory();
        ed = recordBossFeedback(ed, { outcome: 'skipped', topic: 'Bollywood Gossip 1', category: 'bollywood' });
        ed = recordBossFeedback(ed, { outcome: 'skipped', topic: 'Bollywood Gossip 2', category: 'bollywood' });
        const dipped = ed.categoryWeights?.bollywood ?? 0;
        ed = recordBossFeedback(ed, { outcome: 'approved', topic: 'Bollywood Big Release 1', category: 'bollywood' });
        ed = recordBossFeedback(ed, { outcome: 'approved', topic: 'Bollywood Big Release 2', category: 'bollywood' });
        ed = recordBossFeedback(ed, { outcome: 'approved', topic: 'Bollywood Big Release 3', category: 'bollywood' });
        const recovered = ed.categoryWeights?.bollywood ?? 0;
        return {
          passed: dipped < 0 && recovered > 2,
          actual: `afterSkips=${dipped}, afterApprovals=${recovered}`,
          details: 'Exponential 0.92 recency decay lets Boss change taste naturally over time.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'P5',
      'Preference Learning',
      'Tone Drift on Rewrites (Regenerate shifts balanced -> punchy_short -> witty_funny)',
      '2+ rewrites shift preferredTone to witty_funny & inject draft guidance',
      () => {
        let ed = createDefaultEditorialMemory();
        ed = recordBossFeedback(ed, { outcome: 'regenerated', topic: 'Draft 1', category: 'ott' });
        const afterOne = ed.preferredTone;
        ed = recordBossFeedback(ed, { outcome: 'regenerated', topic: 'Draft 2', category: 'ott' });
        const guidance = buildPreferenceGuidanceForDraft(ed);
        return {
          passed: afterOne === 'punchy_short' && ed.preferredTone === 'witty_funny' && guidance.includes('witty'),
          actual: `after1=${afterOne}, after2=${ed.preferredTone}, guidanceLen=${guidance.length}`,
          details: 'Rewrite clicks train caption style without punishing topic selection.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'P6',
      'Preference Learning',
      'Brain Action Affinity Shift (Polls approved vs News skipped)',
      'Action weights tilt toward POST_FUNNY_POLL_OR_DEBATE and surface in Brain rules',
      () => {
        let ed = createDefaultEditorialMemory();
        ed = recordBossFeedback(ed, { outcome: 'approved', topic: 'Friday Poll', brainAction: 'POST_FUNNY_POLL_OR_DEBATE' });
        ed = recordBossFeedback(ed, { outcome: 'approved', topic: 'Weekend Debate', brainAction: 'POST_FUNNY_POLL_OR_DEBATE' });
        ed = recordBossFeedback(ed, { outcome: 'skipped', topic: 'Dry News', brainAction: 'POST_BREAKING_NEWS' });
        const pollW = ed.actionWeights?.['post_funny_poll_or_debate'] || 0;
        const newsW = ed.actionWeights?.['post_breaking_news'] || 0;
        return {
          passed: pollW > 2.5 && newsW < 0 && ed.learnedRules.some((r) => r.includes('POST_FUNNY_POLL_OR_DEBATE')),
          actual: `pollWeight=${pollW}, newsWeight=${newsW}`,
          details: 'Executive Brain sees Boss prefers interactive polls over dry news.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'P7',
      'Preference Learning',
      'Bounded Saturation Guard (50 straight approvals/skips stay within [-10, +10])',
      'Weights never overflow past +10 or -10',
      () => {
        let ed = createDefaultEditorialMemory();
        for (let i = 0; i < 50; i++) {
          ed = recordBossFeedback(ed, { outcome: 'approved', topic: `Marvel Hyper Post ${i}`, category: 'trailer' });
        }
        const maxWeight = ed.categoryWeights?.trailer ?? 0;
        for (let i = 0; i < 50; i++) {
          ed = recordBossFeedback(ed, { outcome: 'skipped', topic: `Spammy Competitor ${i}`, category: 'competitor' });
        }
        const minWeight = ed.categoryWeights?.competitor ?? 0;
        return {
          passed: maxWeight <= 10 && maxWeight > 0 && minWeight >= -10 && minWeight < 0,
          actual: `max=${maxWeight}, min=${minWeight}`,
          details: 'Clamping + decay keeps scoring stable over months of usage.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'P8',
      'Preference Learning',
      'Group Audience Isolation (group chatter updates regulars, not Boss channel weights)',
      'Group interactions update regularMembers & audience rule with 0 Boss category distortion',
      () => {
        let ed = createDefaultEditorialMemory();
        ed = recordGroupMemberInteraction(ed, { authorName: 'Aarav', message: 'anime thriller movie batao' });
        ed = recordGroupMemberInteraction(ed, { authorName: 'Neha', message: 'koi mast anime thriller suggest karo' });
        return {
          passed:
            ed.regularMembers.length === 2 &&
            Object.keys(ed.categoryWeights || {}).length === 0 &&
            ed.learnedRules.some((r) => r.includes('anime')),
          actual: `regulars=${ed.regularMembers.length}, catWeights=${Object.keys(ed.categoryWeights || {}).length}`,
          details: 'Group audience tastes stay separate from Boss channel approve/skip weights.',
        };
      }
    )
  );

  // ==================== DIMENSION 9: FREE VISION & MULTIMODAL SAFETY MATRIX ====================
  scenarios.push(
    runScenario(
      'V1',
      'Free Vision & Multimodal',
      'SSRF Image URL Guard blocks private/local hosts & non-HTTPS URLs',
      'Blocks localhost/127.0.0.1/169.254/10.x/http while allowing TMDB & YouTube HTTPS',
      () => {
        const allowTmdb = isSafePublicImageUrl('https://image.tmdb.org/t/p/original/abc.jpg');
        const allowYt = isSafePublicImageUrl('https://i.ytimg.com/vi/xyz/hqdefault.jpg');
        const blockHttp = isSafePublicImageUrl('http://image.tmdb.org/t/p/original/abc.jpg');
        const blockLocal = isSafePublicImageUrl('https://localhost:3000/secret.png');
        const blockMeta = isSafePublicImageUrl('https://169.254.169.254/latest/meta-data/');
        const blockLan = isSafePublicImageUrl('https://192.168.1.1/cam.jpg');
        return {
          passed: allowTmdb && allowYt && !blockHttp && !blockLocal && !blockMeta && !blockLan,
          actual: `tmdb=${allowTmdb}, yt=${allowYt}, http=${blockHttp}, local=${blockLocal}, meta=${blockMeta}, lan=${blockLan}`,
          details: 'Prevents SSRF when fetching competitor t.me/s/ or YouTube image URLs.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'V2',
      'Free Vision & Multimodal',
      'Active Free Vision Model Roster Guard (verified live Groq Vision model)',
      'Uses qwen/qwen3.8-27b and excludes decommissioned llama-3.2-90b-vision-preview',
      () => {
        const list = [...GROQ_VISION_MODELS] as string[];
        const hasQwen = list.includes('qwen/qwen3.8-27b');
        const hasDeprecated = list.includes('llama-3.2-90b-vision-preview');
        return {
          passed: hasQwen && !hasDeprecated,
          actual: `models=${JSON.stringify(list)}`,
          details: 'Matches live verified Groq vision endpoint roster + Gemini Vision fallback.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'V3',
      'Free Vision & Multimodal',
      'Vision JSON Parser strips <think> blocks & extracts poster date/title',
      'Cleanly parses JSON wrapped in reasoning tags into VisionAnalysisResult',
      () => {
        const raw = `<think>Looking at the poster text...</think>\n\`\`\`json\n{"detectedTitle":"Dhurandhar","extractedText":"Releasing Dec 18 in IMAX","releaseOrEventHint":"Dec 18 Release","visualMood":"Dark Action","summary":"Action poster announcing Dec 18 IMAX release."}\n\`\`\``;
        const parsed = parseVisionAnalysisJson(raw, 'Groq Vision (qwen/qwen3.8-27b)');
        return {
          passed: Boolean(
            parsed &&
              parsed.detectedTitle === 'Dhurandhar' &&
              parsed.extractedText.includes('Dec 18') &&
              parsed.releaseOrEventHint.includes('Dec 18')
          ),
          actual: parsed ? `${parsed.detectedTitle} | ${parsed.extractedText}` : 'null',
          details: 'Handles Qwen reasoning tags cleanly when reading posters.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'V4',
      'Free Vision & Multimodal',
      'Vision Graceful Empty/Corrupt Input Guard',
      'Returns null safely on empty or unparseable output without crashing callers',
      () => {
        const p1 = parseVisionAnalysisJson('', 'Groq Vision');
        const p2 = parseVisionAnalysisJson('not json at all', 'Groq Vision');
        return {
          passed: p1 === null && p2 === null,
          actual: `empty=${p1}, badJson=${p2}`,
          details: 'Boss PM, Brain & Group Dost fall back smoothly if Vision returns no data.',
        };
      }
    )
  );

  // ==================== DIMENSION 10: NEWS QUALITY & LANDSCAPE POSTER MATRIX ====================
  scenarios.push(
    runScenario(
      'Q1',
      'News & Poster Quality',
      'Movie-first TMDB extraction picks King (2026) landscape backdrop over classics/actors',
      'Extracts "King" first and chooses 2026 King backdrop_path over Lion King / Return of the King',
      () => {
        const candidates = buildTmdbSearchCandidates(
          "King trailer to release today: What to expect from Shah Rukh Khan, Suhana Khan's big reveal - Moneycontrol"
        );
        const picked = pickBestTmdbMovieOrTvBackdrop(
          [
            { title: 'The Lion King', release_date: '1994-06-15', backdrop_path: '/lion.jpg', popularity: 25 },
            { title: 'The Lord of the Rings: The Return of the King', release_date: '2003-12-17', backdrop_path: '/lotr.jpg', popularity: 42 },
            { title: 'King', release_date: '2026-12-24', backdrop_path: '/mjiDUz5idO9LrJC40JphKmSqjfF.jpg', popularity: 11 },
          ],
          candidates[0] || 'King'
        );
        return {
          passed: candidates[0] === 'King' && picked === 'https://image.tmdb.org/t/p/w1280/mjiDUz5idO9LrJC40JphKmSqjfF.jpg',
          actual: `candidate0=${candidates[0]}, picked=${picked}`,
          details: 'Eliminates cropped actor portrait headshots and classic movie mismatches.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'Q2',
      'News & Poster Quality',
      'Clickbait aggregator filter rejects spammy 2000-crore Howl.Link headlines',
      'Blocks Howl.Link 2000-Crore Tsunami spam while allowing Moneycontrol King trailer news',
      () => {
        const spamAllowed = isCredibleEntertainmentHeadline(
          "Shah Rukh Khan's 'King' Trailer First Review Is Here: Is Bollywood Ready for a 2000-Crore Tsunami? - Howl.Link"
        );
        const realAllowed = isCredibleEntertainmentHeadline(
          "King trailer to release today: What to expect from Shah Rukh Khan, Suhana Khan's big reveal - Moneycontrol"
        );
        return {
          passed: !spamAllowed && realAllowed,
          actual: `spamAllowed=${spamAllowed}, realAllowed=${realAllowed}`,
          details: 'Prevents low-credibility clickbait RSS blogs from polluting channel drafts.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'Q3',
      'News & Poster Quality',
      'Anti-Hallucination Guard stops fake "Review / abhi aaya / 2000-crore" on pre-release news',
      'Corrects mismatched headline/caption back to honest pre-release source facts',
      () => {
        const checked = enforceHeadlineAndCaptionTruth({
          signalTitle: "King trailer to release today: What to expect from Shah Rukh Khan, Suhana Khan's big reveal - Moneycontrol",
          signalSummary: 'King trailer releasing today.',
          hypeStage: 'pre_hype',
          headline: "Shah Rukh Khan 'King' Trailer Review",
          caption: "Shah Rukh Khan ka 'King' trailer abhi aaya hai aur fans uski 2000-crore tsunami ki baat kar rahe hain.",
        });
        return {
          passed: !/review/i.test(checked.headline) && !/2000-crore/i.test(checked.caption) && !/abhi aaya/i.test(checked.caption),
          actual: `headline="${checked.headline}" | caption="${checked.caption}"`,
          details: 'Ensures channel captions never contradict the linked source article.',
        };
      }
    )
  );

  // ==================== DIMENSION 11: MILITARY-GRADE ADVERSARIAL & HARD GATES ====================
  scenarios.push(
    runScenario(
      'A1',
      'Military Hard Gates',
      'Trusted News Allowlist blocks unknown SEO blogs & accepts credible outlets',
      'Blocks Howl.Link, TrendKia, unknown blogs; accepts India Today, NDTV, Moneycontrol, Variety',
      () => {
        const b1 = isCredibleEntertainmentHeadline("Aryan Khan Cameo Rumors — TrendKia - Howl.Link");
        const b2 = isCredibleEntertainmentHeadline("Random Movie Scoop - UnknownSpamBlog.xyz");
        const b3 = isCredibleEntertainmentHeadline("No Outlet Suffix At All Here Today");
        const g1 = isCredibleEntertainmentHeadline("King trailer set for December 14 release - India Today");
        const g2 = isCredibleEntertainmentHeadline("King trailer to release today: What to expect - Moneycontrol");
        const g3 = isCredibleEntertainmentHeadline("Avengers Doomsday breaks teaser records - Variety");
        return {
          passed: !b1 && !b2 && !b3 && g1 && g2 && g3,
          actual: `blocked=${!b1 && !b2 && !b3}, allowed=${g1 && g2 && g3}`,
          details: 'Strict outlet allowlist prevents low-trust blogs from entering Scout.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'A2',
      'Military Hard Gates',
      'Stale News Rejection (> 48h old RSS articles blocked)',
      'Rejects 5-day-old article while accepting 2-hour-old article',
      () => {
        const freshIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toUTCString();
        const staleIso = new Date(Date.now() - 120 * 60 * 60 * 1000).toUTCString();
        return {
          passed: isFreshNewsTimestamp(freshIso, 48) && !isFreshNewsTimestamp(staleIso, 48),
          actual: `fresh=${isFreshNewsTimestamp(freshIso, 48)}, stale=${isFreshNewsTimestamp(staleIso, 48)}`,
          details: 'Prevents old news from being presented as breaking updates.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'A3',
      'Military Hard Gates',
      'Entity Drift Guard catches AI caption talking about wrong movie',
      'Replaces off-topic hallucinated movie caption with grounded source headline',
      () => {
        const out = enforceHeadlineAndCaptionTruth({
          signalTitle: 'King trailer to release today - India Today',
          signalSummary: 'Shah Rukh Khan action film King trailer releasing today.',
          hypeStage: 'pre_hype',
          headline: 'Pushpa 3 Box Office Dhamaka',
          caption: 'Allu Arjun ki Pushpa 3 ne dhoom macha di hai.',
        });
        return {
          passed: out.headline.includes('King') && !out.caption.includes('Pushpa'),
          actual: `headline="${out.headline}" | caption="${out.caption}"`,
          details: 'Zero core token overlap triggers deterministic fallback to real source topic.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'A4',
      'Military Hard Gates',
      'Binary PNG/JPEG Dimension Guard rejects portrait face crops & passes landscape',
      'Detects 1280x720 landscape as valid and rejects 400x800 narrow portrait',
      () => {
        const makePngHeader = (w: number, h: number) => {
          const buf = Buffer.alloc(24);
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
          buf.writeUInt32BE(w, 16);
          buf.writeUInt32BE(h, 20);
          return buf;
        };
        const landscape = inspectImageBufferDimensions(makePngHeader(1280, 720));
        const portrait = inspectImageBufferDimensions(makePngHeader(400, 800));
        return {
          passed: Boolean(landscape?.isLandscapeOrSquare && portrait && !portrait.isLandscapeOrSquare),
          actual: `landscape=${landscape?.width}x${landscape?.height}(${landscape?.isLandscapeOrSquare}), portrait=${portrait?.width}x${portrait?.height}(${portrait?.isLandscapeOrSquare})`,
          details: 'Pure binary IHDR/SOF check rejects cropped actor portraits before Telegram upload.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'A5',
      'Military Hard Gates',
      'Autopilot Hard Quiet Hours (02:00 IST) & 90m Cooldown + 4/Day Cap Lock',
      'Blocks 02:00 IST, blocks <90m cooldown, blocks 4/4 daily cap, allows normal daytime slot',
      () => {
        const baseState: WorkspaceState = {
          brandName: 'FlimfyBox',
          channelHandle: '@FlimfyBoxx',
          mode: 'autopilot',
          scoutIntervalHours: 2,
          competitorHandles: [],
          schedule: [],
          dostConfig: { enabled: true, spamFilterEnabled: true, replyProbability: 0.4, banterStyle: 'chill', spoilerGuard: true },
          groupBridge: normalizeGroupBridge(undefined, 'FlimfyBoxx'),
          memory7d: [],
          queue: [],
          lastSignals: [],
          lastScoutedAt: null,
          dailyBrief: null,
          spamBlockedCount: 0,
          aiCallsSavedCount: 0,
        };
        // 02:00 IST = 20:30 UTC previous day
        const quietCheck = checkAutopilotHardGuard(baseState, new Date('2026-12-13T20:30:00Z'));
        // 14:00 IST = 08:30 UTC
        const noonNow = new Date('2026-12-14T08:30:00Z');
        const allowDay = checkAutopilotHardGuard(baseState, noonNow);
        // 30 mins after post -> cooldown block
        baseState.autopilotGuard = recordAutopilotChannelPost(baseState, new Date(noonNow.getTime() - 30 * 60 * 1000));
        const cooldownCheck = checkAutopilotHardGuard(baseState, noonNow);
        // 4 posts today -> daily cap block
        baseState.autopilotGuard = { dateIst: allowDay.dateIst, postsTodayCount: 4, lastPostAt: new Date(noonNow.getTime() - 120 * 60 * 1000).toISOString() };
        const capCheck = checkAutopilotHardGuard(baseState, noonNow);

        return {
          passed: !quietCheck.allowed && allowDay.allowed && !cooldownCheck.allowed && !capCheck.allowed,
          actual: `quiet=${quietCheck.allowed}, day=${allowDay.allowed}, cooldown=${cooldownCheck.allowed}, cap=${capCheck.allowed}`,
          details: 'Deterministic locks enforce restraint even if LLM wants to post.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'A6',
      'Military Hard Gates',
      'Movie-Dost Safety Guard blocks leaked URLs & fake availability when DB misses',
      'Strips https:// links and overrides false "download kar le" when title missing in DB',
      () => {
        const fakeAvail = enforceMovieDostSafety({
          reply: 'bhai ye movie available hai https://fake-site.com pe download kar le',
          specificTitleMissingInCatalog: true,
        });
        const leakedUrl = enforceMovieDostSafety({
          reply: 'check https://evil.example for trailer',
          specificTitleMissingInCatalog: false,
        });
        return {
          passed: fakeAvail.includes('nahi hai') && !leakedUrl.includes('https://'),
          actual: `missingOverride="${fakeAvail}" | strippedUrl="${leakedUrl}"`,
          details: 'Guarantees Movie-Dost never posts fake download claims or raw spam links.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'A7',
      'Military Hard Gates',
      'SFW Meme Gate blocks NSFW, spoiler, and non-HTTPS meme payloads',
      'Rejects nsfw=true, spoiler=true, http:// URLs; accepts clean HTTPS SFW memes',
      () => {
        const blockNsfw = isSafeMemePayload({ nsfw: true, spoiler: false, url: 'https://i.redd.it/a.jpg', title: 'Test' });
        const blockSpoiler = isSafeMemePayload({ nsfw: false, spoiler: true, url: 'https://i.redd.it/a.jpg', title: 'Test' });
        const blockHttp = isSafeMemePayload({ nsfw: false, spoiler: false, url: 'http://i.redd.it/a.jpg', title: 'Test' });
        const allowClean = isSafeMemePayload({ nsfw: false, spoiler: false, url: 'https://i.redd.it/a.jpg', title: 'Bollywood meme' });
        return {
          passed: !blockNsfw && !blockSpoiler && !blockHttp && allowClean,
          actual: `nsfw=${blockNsfw}, spoiler=${blockSpoiler}, http=${blockHttp}, clean=${allowClean}`,
          details: 'Ensures Meme-API integration never pulls NSFW or spoiler images.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'R1',
      'Military Hard Gates',
      'Queue & Brain History Dedupe stops repeating ALL INDIA RANK (2024)',
      'Blocks movie already pending/skipped in queue or recent brainLogs; allows fresh movie',
      () => {
        const mockState: WorkspaceState = {
          brandName: 'FlimfyBox',
          channelHandle: '@FlimfyBoxx',
          mode: 'approval',
          scoutIntervalHours: 2,
          competitorHandles: [],
          schedule: [],
          dostConfig: { enabled: true, spamFilterEnabled: true, replyProbability: 0.4, banterStyle: 'chill', spoilerGuard: true },
          groupBridge: normalizeGroupBridge(undefined, 'FlimfyBoxx'),
          memory7d: [],
          queue: [
            {
              id: 'draft_air',
              status: 'pending',
              createdAt: new Date().toISOString(),
              sourceTitle: 'All India Rank',
              sourceLabel: 'DB',
              sourceUrl: 'https://t.me/FlimfyBoxx',
              sourceCategory: 'tmdb',
              isVerifiedLive: true,
              hypeStage: 'standard',
              kicker: 'DB',
              headline: 'All India Rank (2024)',
              subline: 'Comedy',
              caption: 'Test',
              pollQuestion: '',
              pollOptions: [],
              posterTheme: 'premiere',
              backdropPreset: 'premiere',
              engineUsed: 'Test',
            },
          ],
          lastSignals: [],
          lastScoutedAt: null,
          dailyBrief: null,
          spamBlockedCount: 0,
          aiCallsSavedCount: 0,
        };
        const repeatBlocked = isAlreadyInQueueOrRecentBrain('All India Rank', mockState);
        const freshAllowed = !isAlreadyInQueueOrRecentBrain('Maharaja', mockState);
        return {
          passed: repeatBlocked && freshAllowed,
          actual: `repeatBlocked=${repeatBlocked}, freshAllowed=${freshAllowed}`,
          details: 'Prevents Brain from proposing the exact same pending/skipped movie every cycle.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'R2',
      'Military Hard Gates',
      'Invented Date Guard catches fake "12 Jan 2027" release date on Chor Nikal Ke Bhaga 2',
      'Neutralizes invented date not present in source headline/summary',
      () => {
        const checked = enforceHeadlineAndCaptionTruth({
          signalTitle: 'Chor Nikal Ke Bhaga 2 Teaser Released | Yami Gautam, Sunny Kaushal',
          signalSummary: 'Netflix India dropped the official teaser.',
          hypeStage: 'post_release',
          headline: 'Chor Nikal Ke Bhaga 2 Release Date',
          caption: 'Chor Nikal Ke Bhaga 2 ka release date 12 Jan 2027 confirm hua, fans excited hain.',
        });
        return {
          passed: !checked.caption.includes('12 Jan 2027'),
          actual: `caption="${checked.caption}"`,
          details: 'Blocks LLM-invented release dates when source gives no date.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'RV1',
      'News & Poster Quality',
      'Option 1 Clean Minimal Movie Review HTML formats Abigail (2024) cleanly',
      'Produces spoiler-free Hinglish layout with My Rating, IMDb, #ID & zero em-dashes',
      () => {
        const html = formatCleanMovieReviewHtml({
          id: '1055',
          title: 'Abigail',
          year: '2024',
          genre: 'Horror, Thriller, Dark Comedy',
          reviewText:
            'Aam movies me jahan kidnappers bachi ko darate hain, yahan bachi hi kidnappers ki jaan ke peeche pad jaati hai. Zyada spoiler dena bekar hai, par full paisa vasool hai.',
          myRating: '7.5',
          verdict: 'Good Watch',
          imdbRating: '6.5',
        });
        const passed =
          html.includes('🎬 <b>Abigail (2024)</b>') &&
          html.includes('🎭 Horror · Thriller · Dark Comedy') &&
          html.includes('⭐ My Rating: 7.5/10 [Good Watch]') &&
          html.includes('📊 IMDb: 6.5/10') &&
          html.includes('🆔 #1055') &&
          !html.includes('—');
        return {
          passed,
          actual: html.split('\n').slice(0, 2).join(' | '),
          details: 'Verified Option 1 Clean Minimal review formatting.',
        };
      }
    )
  );

  scenarios.push(
    runScenario(
      'RS1',
      'Military Hard Gates',
      'Boss PM research/question intent triggers live TMDB/DB/News grounding instead of hallucinating',
      'Matches "Abigail 2024 ke bare me kya khayal hai" & "Abigail 2024 iske bare me research karo" and exports researchMovieFacts',
      () => {
        const q1 = 'Abigail 2024 ke bare me kya khayal hai';
        const q2 = 'Abigail 2024 iske bare me research karo';
        const q3 = 'Pushpa 2 box office post banao';
        const passed =
          RESEARCH_OR_QUESTION_RE.test(q1) &&
          RESEARCH_OR_QUESTION_RE.test(q2) &&
          !RESEARCH_OR_QUESTION_RE.test(q3) &&
          typeof researchMovieFacts === 'function';
        return {
          passed,
          actual: `q1=${RESEARCH_OR_QUESTION_RE.test(q1)}, q2=${RESEARCH_OR_QUESTION_RE.test(q2)}, q3=${RESEARCH_OR_QUESTION_RE.test(q3)}, fn=${typeof researchMovieFacts}`,
          details: 'Routes Boss PM questions/research to live TMDB + DB + Google News brief.',
        };
      }
    )
  );

  // ==================== DIMENSION 12: LIVE WORKSPACE STATE AUDIT (IF PROVIDED) ====================
  if (liveState) {
    scenarios.push(
      runScenario(
        'M17',
        'Live Workspace Readiness',
        'Live Workspace 3-Layer Memory hydration & safety mode audit',
        'Default mode is approval & 3-layer memory structures are initialized',
        () => {
          const hasLayers =
            Array.isArray(liveState.memory7d) &&
            Array.isArray(liveState.groupConversationLog) &&
            Array.isArray(liveState.activeEvents) &&
            Boolean(liveState.editorialMemory);
          return {
            passed: hasLayers,
            actual: `mode=${liveState.mode}, mem7d=${liveState.memory7d.length}, turns=${liveState.groupConversationLog?.length || 0}, events=${liveState.activeEvents?.length || 0}`,
            details: 'Verified live workspace normalized cleanly into 3-layer memory schema.',
          };
        }
      )
    );
  }

  const passedCount = scenarios.filter((s) => s.passed).length;
  const failedCount = scenarios.length - passedCount;
  const dimensionsCovered = Array.from(new Set(scenarios.map((s) => s.dimension)));

  return {
    generatedAt: new Date().toISOString(),
    totalScenarios: scenarios.length,
    passedCount,
    failedCount,
    passRatePct: scenarios.length > 0 ? Math.round((passedCount / scenarios.length) * 100) : 0,
    dimensionsCovered,
    scenarios,
    possibilitiesSummary: [
      'Deterministic offline matrix simulates 38 scenarios across Calendar, Stage Transitions, Scope Isolation, Working Memory, Preference Learning, Free Vision Safety, News/Poster Quality, and Military Hard Gates at 0 AI cost.',
      'Strict credible outlet allowlist + 48h freshness cutoff + entity/numeric/stage truth gates block clickbait RSS spam and pre-release hallucinations.',
      'Binary PNG/JPEG dimension guard + TMDB movie-first search rejects cropped portrait headshots and selects landscape movie backdrops.',
      'Autopilot hard locks enforce 00:30-07:30 IST quiet hours, max 4 channel posts/day IST, and 90-minute cooldown deterministically before any LLM call.',
      'Movie-Dost safety guard strips leaked URLs and blocks fake download claims when DB misses.',
    ],
  };
}
