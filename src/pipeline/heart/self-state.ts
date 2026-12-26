// ────────────────────────────────────────
// 心流层 — 此刻的自我状态(叙述合成)
// ────────────────────────────────────────
//
// 之前的形态:[当前状态][今日状态][社交状态][最近执念][本群节奏] 五六个
// 独立标签块散在 prompt 里 —— 像一张体检表,不像一个"人此刻的样子"。
// 这里把 life-state / mood / focus / 孤独感 / 执念 合成**一段第一人称
// 叙述**,心流判断和写手共用同一份 —— 决定"接不接"的我和决定"怎么说"
// 的我是同一个我。
//
// 纯组装,无 LLM 调用;每个来源都 fail-soft(debug 留痕,不再静默)。
// 审计 #38:四个独立异步源并行取(旧码 6 段串行 await,Redis RTT 串成
// 一列);同回合判断与写作共用一份快照(memo 在 turnContext 上,见
// pipeline.ts 心流分支),所以这里同时产出含/不含 lastThought 两个变体。

import { getLifeState } from '../../tracking/life-state.js';
import { logger } from '../../shared/logger.js';
import { env } from '../../env.js';

export interface SelfState {
  /** 第一人称叙述,2-5 句(含「你刚才心里想的是…」,如有) */
  narration: string;
  /**
   * 同上但不含 lastThought 句。回复路径已把当下心流的 heartWhy 作为
   * [你的念头] 注入时用这份 —— 否则同一句话写两遍(review #14)。
   */
  narrationNoThought: string;
  /** 0..1(life-state energy × focus 融合,供调试/遥测) */
  energy: number;
  /** Read-only background, not a script to narrate in every conversation. */
  background?: readonly string[];
}

export async function composeSelfState(chatId: number, relevantText = ''): Promise<SelfState> {
  // 四个独立异步源并行取;组装仍按固定顺序(life → mood → focus →
  // social → thought → stance → obsession),叙述与旧版逐字一致。
  const [moodPart, focusVal, socialPart, mindData, obsessionPart, hobbyPart, schoolNarrative, weatherPart, yesterdayPart, innerTendencies] = await Promise.all([
    (async (): Promise<string | null> => {
      try {
        const { getChatMood, moodPromptHint } = await import('../../tracking/mood.js');
        const hint = moodPromptHint(getChatMood(chatId));
        // moodPromptHint 已是自然语句,去掉可能的标签前缀
        return hint ? hint.replace(/^\[[^\]]*\]\s*/, '') : null;
      } catch (err) {
        logger.debug({ err, chatId }, 'self-state: mood source failed');
        return null;
      }
    })(),
    (async (): Promise<number | null> => {
      try {
        const { getFocus } = await import('../turn/focus.js');
        return await getFocus(chatId);
      } catch (err) {
        logger.debug({ err, chatId }, 'self-state: focus source failed');
        return null;
      }
    })(),
    (async (): Promise<string | null> => {
      try {
        const { socialStateHint } = await import('../../tracking/social-needs.js');
        return (await socialStateHint(chatId)) || null;
      } catch (err) {
        logger.debug({ err, chatId }, 'self-state: social source failed');
        return null;
      }
    })(),
    (async (): Promise<{ lastThought?: string; stance?: string } | null> => {
      try {
        const { getMind } = await import('./mind.js');
        return await getMind(chatId);
      } catch (err) {
        logger.debug({ err, chatId }, 'self-state: mind source failed');
        return null;
      }
    })(),
    (async (): Promise<string | null> => {
      try {
        const { getObsession } = await import('../../tracking/obsessions.js');
        const ob = await getObsession();
        // hint 是带标签的完整段,这里只要 flavor 短句
        const flavor = ob.hint.replace(/^\[[^\]]*\]\s*/, '').split('。')[0];
        return flavor || null;
      } catch (err) {
        logger.debug({ err, chatId }, 'self-state: obsession source failed');
        return null;
      }
    })(),
    // 长期爱好(从群友爱好蒸馏,慢变量;区别于 obsession 的 3h 短周期轮换)
    (async (): Promise<string | null> => {
      try {
        const { getHobbyFlavor } = await import('../../tracking/hobbies.js');
        return await getHobbyFlavor(chatId);
      } catch (err) {
        logger.debug({ err, chatId }, 'self-state: hobby source failed');
        return null;
      }
    })(),
    // A3:今日感想(每日 cron 生成的一句碎碎念,Redis 缓存)
    (async (): Promise<string | null> => {
      try {
        const { env } = await import('../../env.js');
        if (!env().SCHOOL_SCHEDULE_ENABLED) return null;
        const { getRedis } = await import('../../db/redis.js');
        const { schoolNarrativeKey } = await import('../../cron/school-day-plan.js');
        const { beijingDateKey } = await import('../../shared/beijing-time.js');
        return (await getRedis().get(schoolNarrativeKey(beijingDateKey()))) || null;
      } catch (err) {
        logger.debug({ err, chatId }, 'self-state: school narrative source failed');
        return null;
      }
    })(),
    // 天气环境感知（真人感：一句话事实，fail-soft）
    (async (): Promise<string | null> => {
      try {
        const { getWeatherHint } = await import('../../shared/weather.js');
        return await getWeatherHint();
      } catch (err) {
        logger.debug({ err, chatId }, 'self-state: weather source failed');
        return null;
      }
    })(),
    // 昨日回忆（跨天连续：真人记得自己昨天在干嘛/做过什么）
    (async (): Promise<string | null> => {
      try {
        // 北京时间今日 0 点的 unix 秒（统一 helper，不依赖宿主 TZ）
        const { beijingDateKey, beijingDayStartSec } = await import('../../shared/beijing-time.js');
        const todayStartSec = beijingDayStartSec();
        const yesterdayStartSec = todayStartSec - 86400;
        const parts: string[] = [];
        // 昨日作息碎碎念（与今日感想同一条 cron 管道，按日期 key 取昨天）
        try {
          const { env } = await import('../../env.js');
          if (env().SCHOOL_SCHEDULE_ENABLED) {
            const { getRedis } = await import('../../db/redis.js');
            const { schoolNarrativeKey } = await import('../../cron/school-day-plan.js');
            const yDate = beijingDateKey(yesterdayStartSec * 1000);
            const narr = await getRedis().get(schoolNarrativeKey(yDate));
            if (narr) parts.push(`昨天的角色生活设定（模拟）：「${narr.slice(0, 80)}」`);
          }
        } catch { /* optional */ }
        // 昨日最后一条 digest（bot 昨天实际做成的事）
        try {
          const { digestsSince } = await import('../../meta/session-digest.js');
          const yesterday = digestsSince(yesterdayStartSec, 60, { sourceChatId: chatId }).filter((d) => d.createdAt < todayStartSec);
          const last = yesterday[yesterday.length - 1];
          if (last) parts.push(`昨天的经历记录（结果以记录为准）：「${last.text.slice(0, 80)}」`);
        } catch { /* optional */ }
        if (!parts.length) return null;
        return parts.join('；') + '（都是昨天的事，心里有数就好，别当今天的话题硬提）';
      } catch (err) {
        logger.debug({ err, chatId }, 'self-state: yesterday recall source failed');
        return null;
      }
    })(),
    (async (): Promise<string[]> => {
      if (!env().EMOTION_CONTINUITY_ENABLED) return [];
      try {
        const { getInnerStateTendencies } = await import('../../agent/emotion-continuity.js');
        return getInnerStateTendencies(chatId);
      } catch (err) {
        logger.debug({ err, chatId }, 'self-state: continuous disposition unavailable');
        return [];
      }
    })(),
  ]);

  const before: string[] = [];
  let energy = 0.8;

  // 作息/精力(同步,确定性)
  let lifeSleeping = false;
  let lifeEating = false;
  try {
    const ls = getLifeState();
    energy = ls.energy;
    lifeSleeping = ls.state === 'sleeping';
    lifeEating = ls.state === 'eating';
    if (ls.state === 'sleeping') before.push('现在是深夜,你困得不行,刚被消息吵醒,迷迷糊糊的');
    else if (ls.state === 'eating') before.push('你正在吃饭,一边扒饭一边瞄手机');
    else if (ls.lazyDay) before.push('今天你莫名蔫蔫的,什么都提不起劲,能少说就少说');
    else if (ls.hint?.includes('夜深')) before.push('夜深了,你有点困但还赖着没睡');
    else if (ls.hint?.includes('刚睡醒')) before.push('你刚睡醒没多久,还有点迷糊');
  } catch (err) {
    logger.debug({ err, chatId }, 'self-state: life source failed');
  }

  // 上学日程(功能 A):睡眠硬门优先(睡着不注入);午饭由 life-state eating 覆盖,
  // 避免"在上课"和"在吃饭"打架。只调语气,行为延迟仍由 life-state 决定。
  if (!lifeSleeping && !lifeEating) {
    try {
      const { getSchoolSelfStateLine } = await import('../../tracking/school-state.js');
      const schoolLine = getSchoolSelfStateLine();
      if (schoolLine) before.push(schoolLine);
    } catch (err) {
      logger.debug({ err, chatId }, 'self-state: school source failed');
    }
  }

  // 天气(环境感知):睡着/吃饭时别违和地关心天气
  if (weatherPart && !lifeSleeping && !lifeEating) before.push(weatherPart);

  // 群心情(mood)
  if (moodPart) before.push(moodPart);

  // 对话热度(focus)
  if (focusVal !== null) {
    // 只给事实性在场感,不带"收着点"指令 —— 刷屏自检的规范表述在
    // heart.md,三处同时下达同一指令会把心流压成过度沉默(review #10)
    if (focusVal > 0.65) before.push('这个群你刚才说过几句话了');
    else if (focusVal < 0.18) before.push('这个群你最近没怎么看,半挂机状态');
    energy = energy * 0.6 + focusVal * 0.4;
  }

  // 孤独感
  if (socialPart) before.push(socialPart);

  // 持续内心(L2):上一个念头/立场延续,不再每条消息失忆重启
  const thoughtPart = mindData?.lastThought
    ? `你刚才心里想的是:「${mindData.lastThought}」`
    : null;
  const after: string[] = [];
  if (mindData?.stance) after.push(`你最近一次发言的落点:「${mindData.stance}」(别自相矛盾)`);

  // 本周执念
  if (obsessionPart) after.push(obsessionPart);

  // 长期爱好(慢变量,别当话题硬提,只有别人正好聊到才淡淡带一句)
  if (hobbyPart) after.push(`你最近挺喜欢:${hobbyPart}(只是你自己的小爱好,别主动开话题,别人正好聊到才淡淡带一句)`);

  // A3:今日感想(睡着时不提,免得跟"困得不行"打架)
  if (schoolNarrative && !lifeSleeping) after.push(`今天你心里念叨着:「${schoolNarrative}」`);

  // 昨日回忆(跨天连续)。2026-08-31 修复:睡着时也保留——凌晨被吵醒时
  // 砍掉它是"失忆感"的来源(只剩"迷迷糊糊"一句,没有任何记忆锚点)。
  // 真人半夜被叫醒也记得昨天干了什么,只是反应慢。
  if (yesterdayPart) after.push(yesterdayPart);

  const make = (withThought: boolean): string => {
    if (env().EMOTION_CONTINUITY_ENABLED) {
      const candidates = [moodPart, ...innerTendencies, withThought ? thoughtPart : null,
        mindData?.stance ? `你仍记得自己的看法：${mindData.stance}；有新证据时可以改主意` : null, socialPart];
      const selected = [...new Set(candidates.filter((x): x is string => !!x))].slice(0, 2).map(x => x.slice(0, 180));
      // These are simulated character-setting facts. They are never promoted
      // to evidence of an actual school day, meal or offline encounter.
      if (/学校|上课|吃饭|睡觉|作息/u.test(relevantText) && schoolNarrative) {
        selected.push(`角色设定里的生活片段（模拟，不是真实经历）：${schoolNarrative.slice(0, 120)}`);
      } else if (/昨天|前一天|前两天/u.test(relevantText) && yesterdayPart) {
        selected.push(yesterdayPart.slice(0, 200));
      }
      return (selected.length ? selected.join('；') + '。' : '此刻没有特别强烈的情绪，顺着眼前的人和话题说就好。')
        + '让感受自然影响语气和选择，不必逐项汇报内心状态，也不必每句重复口癖。';
    }
    const all = [...before, ...(withThought && thoughtPart ? [thoughtPart] : []), ...after];
    return all.length > 0 ? all.join('；') + '。' : '你状态正常,精神还不错。';
  };

  const narration = make(true);
  const narrationNoThought = make(false);

  logger.debug(
    { chatId, energy, parts: before.length + after.length + (thoughtPart ? 1 : 0) },
    'Self-state composed',
  );
  return { narration, narrationNoThought, energy,
    ...(env().EMOTION_CONTINUITY_ENABLED ? { background: [...before, ...after] } : {}) };
}
