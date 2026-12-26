import type { Bot, Context } from 'grammy';
import type { Update } from 'grammy/types';
import { isPlatformInternalId } from '../../platform/identity-store.js';
import { env } from '../../env.js';
import { logger } from '../../shared/logger.js';
import { logTextMeta } from '../../shared/log-text.js';
import { isDM } from '../../shared/chat.js';
import { isDuplicate } from '../middleware/dedup.js';
import { isRateLimited } from '../middleware/rate-limit.js';
import { detectDirectInteraction } from '../../pipeline/timing/direct-interaction.js';
import { getBotIdentity } from '../bot.js';
import { formatMessage } from '../../pipeline/formatter.js';
import { isMetaSubagentChat, getAttentionAccumulator } from '../../meta/index.js';
import {
  metaMuteBlocksReply,
  tryMetaIngressIntercepts,
} from '../../meta/ingress-intercepts.js';
import { silenceNonConversationalBot, tryMetaCommand } from '../../meta/commands.js';
import { classifyAttentionLayer } from '../../meta/classify-layer.js';
import { evaluateMetaPassiveGate } from '../../meta/passive-gate.js';
import {
  runMetaBookkeepingHooks,
  metaSleepGate,
  messageHasMedia,
} from '../../meta/bookkeeping.js';
import { appendTelegramMessageEvent } from '../../agent/cognitive-events.js';
import { currentIngressIdentity, telegramEventIdentity } from '../../ingress/durable.js';
import { resolveConversationScope } from '../../shared/privacy-scope.js';
import type { UpdateLike } from '../../shared/types.js';
import { trackIngressTask } from '../../ingress/background.js';
import { observePendingIntent, pendingIntentForEvent, pendingIntentEnabled, inspectPendingIntent } from '../../meta/pending-intent.js';
import { tryHandleUpdateCommand } from '../../admin/update-requests.js';
import { tryHandleJournalConfigCommand } from '../../admin/business-config.js';
import { tryHandlePluginCommand } from '../../admin/plugin-commands.js';
import type { LiveIngressOutcome } from '../../nyatos/shadow.js';
import { isCorrectionCooling } from '../../pipeline/correction-cooldown.js';

/** Shared ingress after each platform has authenticated, filtered and mapped its event. */
export async function ingestChatUpdate(update: Update): Promise<void> {
  const msg = update.message ?? update.edited_message ?? update.channel_post ?? update.edited_channel_post;
  if (!msg) return;

  // Skip forum topic service messages (topic created/edited/closed/reopened) — no user content.
  const msgRecord = msg as unknown as Record<string, unknown>;
  if (msgRecord['forum_topic_created'] || msgRecord['forum_topic_edited'] || msgRecord['forum_topic_closed'] || msgRecord['forum_topic_reopened']) {
    return;
  }

  const chatId = msg.chat.id;
  const messageId = msg.message_id;
  const userId = msg.from?.id;
  const isEdit = !!(update.edited_message ?? update.edited_channel_post);
  const hostUpdate = update as Update & UpdateLike;
  const source = currentIngressIdentity();
  if (source) hostUpdate.__nyatEventIdentity = source;
  else if (!isPlatformInternalId(chatId)) {
    const account = resolveConversationScope(chatId)?.accountId;
    // Never trust an inbound JSON property as host provenance.
    delete hostUpdate.__nyatEventIdentity;
    if (account) hostUpdate.__nyatEventIdentity = telegramEventIdentity(update, account) ?? undefined;
  }
  if (env().MEMORY_PROJECTION_OUTBOX_ENABLED) {
    const sourceMessage = formatMessage(hostUpdate);
    if (sourceMessage) {
      const { persistMemorySource } = await import('../../memory/source-store.js');
      // Store the actual incoming body, before Redis dedup or model enrichment.
      // AI media descriptions are derived material, not a rewrite of this source.
      persistMemorySource(chatId, sourceMessage);
    }
  }

  try {
    if (await isDuplicate(chatId, messageId, isEdit, msg.edit_date, hostUpdate.__nyatEventIdentity?.eventId)) return;
  } catch (err) {
    logger.warn({ err, chatId, messageId }, 'Dedup check failed, proceeding');
  }

  // Deterministic owner commands precede both Meta and legacy model routing.
  if (await tryHandleUpdateCommand(update) || await tryHandleJournalConfigCommand(update) || await tryHandlePluginCommand(update)) return;

  if (pendingIntentEnabled() && isMetaSubagentChat(chatId)) {
    const input = formatMessage(hostUpdate);
    if (input) observePendingIntent(chatId, input);
  }

  // G8 A/B 基线的分母。**必须记在这里**:handleUpdate 是四种 Telegram 事件的唯一收口，
  // 记在去重之后（重复投递不算“又看见一条”）、命令/Attention 分流之前。
  trackIngressTask(import('../../metrics/social-ledger.js')
    .then(({ recordMessageSeen }) => recordMessageSeen(chatId))
    .catch(() => { /* telemetry never breaks ingest */ }));

  // AGI-003: durable metadata-only ingress fact. Keep the id locally so every
  // downstream path reads the same event-anchored snapshot.
  const cognitiveAnchorEventId = appendTelegramMessageEvent({
    platform: isPlatformInternalId(chatId) ? 'qq' : 'telegram',
    update: update,
    chatId,
    messageId,
    ...(userId && userId > 0 ? { userId } : {}),
    occurredAt: Math.floor(msg.date ?? Date.now() / 1000),
  });

  // 消息入口可观测（2026-08-22「bot 没回复我」排查的教训：入口没有 info 日志，
  // 「消息到底进没进系统」无法一秒定位）。dedup 之后记，重复投递不算。
  {
    const text = (msg.text ?? msg.caption ?? '') as string | undefined;
    logger.info(
      {
        chatId,
        messageId,
        uid: userId,
        isEdit,
        // telegram 的服务端时间戳（秒）。和我们自己的 time（毫秒）相减就是
        // **发布延迟**：用户按下发送 → telegram 收到 → 推到我们这里。
        // 2026-09-22：用户报"消息从发出到bot收到要4-6s、bot反应10-16s、
        // 发出去3-4s，叠加起来显得迟钝前言不搭后语"。不量就没法判断该修哪段。
        occurredAt: Math.floor(msg.edit_date ?? msg.date ?? Date.now() / 1000),
        ...logTextMeta(text || '[sticker/图/附件]', 40),
      },
      'message in',
    );
  }

  try {
    if (userId && (await isRateLimited(userId))) return;
  } catch (err) {
    logger.warn({ err, userId }, 'Rate limit check failed, proceeding');
  }

  const senderChat = msg.sender_chat;
  const senderChatUsername = senderChat && 'username' in senderChat ? senderChat.username : undefined;
  const senderChatTitle = senderChat && 'title' in senderChat ? senderChat.title : undefined;
  const isAnonymousAdmin = msg.from?.id === 1087968824;
  const displayName = (isAnonymousAdmin || !msg.from)
    ? (senderChatTitle ?? senderChatUsername ?? 'channel')
    : (msg.from.username ?? msg.from.first_name ?? 'unknown');

  logger.debug(
    {
      chatId,
      messageId,
      from: displayName,
      text: (msg.text ?? msg.caption)?.slice(0, 80),
    },
    'Message received',
  );

  // Silence-alert 数据源:人类消息入站埋点(排除 bot 自己 / 匿名频道)。
  // 放在去重+限流之后、Meta/legacy 分流之前——两条路径都覆盖。
  // direct = DM/私聊、@bot、昵称、回复 bot、命令 —— 这类消息 bot 必须接,
  // 群聊普通消息不记 direct(决定不插话是正常行为,不触发沉默告警)。
  if (userId && msg.from && !msg.from.is_bot && userId !== 1087968824) {
    const directKind = detectDirectInteraction(update, {
      botUid: getBotIdentity(chatId).uid,
      botUsername: getBotIdentity(chatId).username,
      botNicknames: getBotIdentity(chatId).nicknames,
      editByContentOnly: true,
    });
    // 沉默告警只关心「bot 必须接话」的消息:
    // - slash 命令(如 /checkin)有自己的 handler 路径,不走 Meta 回复回路 → 不算 direct
    // - bot 睡眠期 @bot 会进 sleep-queue,早晨 catch-up 补回 → 不记 direct(有兜底机制)
    const isSlashCommand = directKind === 'command';
    const direct = !isSlashCommand && (isDM(chatId) || directKind !== null);
    if (direct) {
      trackIngressTask(import('../../tracking/reply-activity.js')
        .then(async ({ recordHumanMessage }) => {
          // 睡眠期不记 direct:消息已由 sleep-queue 接管,醒来 catch-up。
          const { isAsleep } = await import('../../tracking/sleep.js');
          if (await isAsleep()) return;
          recordHumanMessage(chatId, { direct: true });
        })
        .catch(() => {}));
    } else {
      // 非 direct 消息也保持 lastHuman 新鲜度(用于 humanStale 判定),但不触发告警。
      trackIngressTask(import('../../tracking/reply-activity.js')
        .then(({ recordHumanMessage }) => recordHumanMessage(chatId))
        .catch(() => {}));
    }
  }

  // Meta is the sole chat runtime: commands run inline, other messages enter Attention.
  if (isMetaSubagentChat(chatId)) {
    const botIdentity = getBotIdentity(chatId);
    const directKind = detectDirectInteraction(update, {
      botUid: botIdentity.uid,
      botUsername: botIdentity.username,
      botNicknames: botIdentity.nicknames,
      editByContentOnly: true,
    });
    const isDirect = directKind !== null;
    const rawText = msg.text ?? msg.caption ?? '';
    const qqGroup = chatId < 0 && isPlatformInternalId(chatId);

    {
      const formatted = formatMessage(update);
      if (!formatted) {
        logger.debug({ chatId, messageId }, 'Meta path: formatMessage empty, drop');
        return;
      }
      formatted.pendingIntent = pendingIntentForEvent(formatted.eventIdentity?.eventId);

      const finishMeta = async (fm: typeof formatted): Promise<'done'> => {
        try {
          const { addMessage } = await import('../../pipeline/context/manager.js');
          await addMessage(chatId, fm, fm.messageThreadId);
        } catch (err) {
          logger.debug({ err, chatId }, 'Meta path: addMessage failed (non-critical)');
        }
        trackIngressTask(import('../../memory/chroma.js')
          .then(({ memorizeMessage }) => memorizeMessage(chatId, fm))
          .catch(() => {}));
        trackIngressTask(import('../../tracking/activity.js')
          .then(({ recordMessage }) => recordMessage(chatId, fm.messageId, fm.uid))
          .catch(() => {}));
        try {
          const { recordUserMessage } = await import('../../tracking/user-profile.js');
          if (fm.role === 'user' && fm.uid > 0) {
            recordUserMessage(
              chatId,
              fm.uid,
              fm.username,
              fm.fullName,
              fm.senderTag,
              fm.textContent,
            );
          }
        } catch {
          /* non-critical */
        }

        runMetaBookkeepingHooks(chatId, fm);

        if (await silenceNonConversationalBot(chatId, fm, botIdentity)) return 'done';
        if (await tryMetaCommand(chatId, fm, { isDirect, botUsername: botIdentity.username }) === 'handled') {
          logger.info({ chatId, messageId }, 'Meta path: command handled');
          return 'done';
        }

        if (qqGroup && isDirect && !fm.isBot && !fm.isAnonymous && !isEdit && !fm.isForwarded) {
          const text = fm.textContent.replace(/^@\S+\s+/u, '').trim();
          const rule = /^(?:请)?(?:别|不要|先别)回复我(?:了)?[。！!]?$/u.test(text) ? 'self_mute_request'
            : /^(?:请)?(?:恢复回复我|可以回复我了)[。！!]?$/u.test(text) ? 'self_unmute_request' : null;
          if (rule) {
            const { tryMuteCommandIntercepts } = await import('../../pipeline/stages/intercepts.js');
            if (await tryMuteCommandIntercepts(chatId, fm, { rule } as Parameters<typeof tryMuteCommandIntercepts>[2])) return 'done';
          }
        }


        // A directly addressed stop must reach the durable grant revocation
        // before mute, pending-input holds, sleeping or a queued Heart batch.
        if (chatId < 0 && isDirect && !fm.isBot && !fm.isAnonymous) {
          const { tryCorrectionIntercept } = await import('../../pipeline/stages/intercepts.js');
          if (await tryCorrectionIntercept(chatId, fm, { addressedRule: 'direct' })) return 'done';
        }
        // Do not feed a cancelled participation through the earlier post-task
        // follow-up window or pending-intent/direct dispatch shortcuts either.
        if (chatId < 0 && await isCorrectionCooling(chatId)) return 'done';

        if (pendingIntentEnabled() && fm.role === 'user' && !fm.isBot && !fm.pendingIntent) {
          logger.warn({ chatId, messageId }, 'Meta input has no authenticated pending-intent source; reply held');
          return 'done';
        }

        // Explicit same-author hold/cancel precedes Heart and direct dispatch.
        // Release re-evaluates this Attention lane; it never sends an old draft.
        if (pendingIntentEnabled() && fm.pendingIntent) {
          const pending = inspectPendingIntent(fm.pendingIntent);
          if (pending.state === 'held' || pending.state === 'cancelled' || fm.pendingIntent.inputControl === 'release') {
            await getAttentionAccumulator().ingestAsync({ chatId, layer: 'L0', reason: 'pending_input_control',
              messageId, userId, textPreview: fm.textContent.slice(0, 200), messageThreadId: fm.messageThreadId,
              cognitiveAnchorEventId, pendingIntent: fm.pendingIntent });
            return 'done';
          }
        }

        // Post-task 发酵窗口:人类群消息额外缓冲进窗口(附加式,不影响下方任何闸门)。
        // 放在 mute/sleep/heart 之前——被这些闸门丢掉的非 direct 消息恰恰是窗口要捞的。
        if (fm.role === 'user' && !fm.isBot) {
          try {
            const { ingestIncomingPostTask } = await import('../../subagent/post-task-window.js');
            ingestIncomingPostTask(chatId, {
              messageId: fm.messageId,
              userId: fm.uid,
              username: fm.username || fm.fullName,
              textPreview: (fm.textContent || rawText).slice(0, 200),
              messageThreadId: fm.messageThreadId,
              cognitiveAnchorEventId,
            });
          } catch (err) {
            logger.debug({ err, chatId, messageId }, 'post-task window ingest failed');
          }
        }

        // NyatOS Phase 2.4: ingress shadow. Runs BEFORE any gate so the sample
        // is unbiased — the earlier version sat after the heart branch and only
        // saw 3 of 12 messages, because coalesce/cooldown/engagement had already
        // dropped the rest. Those dropped messages are exactly what the rewrite
        // must be judged on. Fire-and-forget: never delays or blocks the reply.
        const noteLiveOutcome = (outcome: LiveIngressOutcome): void => {
          if (!env().NYATOS_SHADOW_ENABLED) return;
          // Only record for chats the shadow actually observed; otherwise the
          // ledger fills with outcomes that have no matching shadow verdict and
          // the join becomes meaningless.
          trackIngressTask(import('../../nyatos/shadow.js')
            .then(({ isNyatosShadowChat, recordLiveOutcome }) => {
              if (!isNyatosShadowChat(chatId, {
                enabled: env().NYATOS_SHADOW_ENABLED,
                chatIds: env().NYATOS_SHADOW_CHAT_IDS,
              })) return;
              recordLiveOutcome({ chatId, messageId: fm.messageId, outcome });
            })
            .catch(() => { /* telemetry only */ }));
        };
        if (env().NYATOS_SHADOW_ENABLED && fm.role === 'user' && !fm.isBot) {
          trackIngressTask((async () => {
            try {
              const [{ runIngressShadow }, { getRecent }] = await Promise.all([
                import('../../nyatos/shadow.js'),
                import('../../pipeline/context/manager.js'),
              ]);
              const recent = await getRecent(chatId, 20).catch(() => []);
              await runIngressShadow({
                chatId,
                message: fm,
                recent,
                botUid: getBotIdentity(chatId).uid,
                enabled: env().NYATOS_SHADOW_ENABLED,
                chatIds: env().NYATOS_SHADOW_CHAT_IDS,
              });
            } catch (err) {
              logger.debug({ err, chatId }, 'ingress shadow failed (non-critical)');
            }
          })());
        }

        if (metaMuteBlocksReply(chatId, fm, isDirect)) {
          logger.debug({ chatId, uid: fm.uid }, 'Meta path: muted, skip Attention');
          noteLiveOutcome('silent');
          return 'done';
        }

        const intercept = await tryMetaIngressIntercepts(chatId, fm, { isDirect });
        if (intercept === 'handled') {
          logger.info({ chatId, messageId }, 'Meta path: feature intercept handled');
          noteLiveOutcome('intercepted');
          return 'done';
        }
        if (chatId < 0 && await isCorrectionCooling(chatId)) {
          noteLiveOutcome('silent');
          return 'done';
        }

        const textPreview = (fm.textContent || rawText).slice(0, 200);
        const layerDec = classifyAttentionLayer({
          chatId,
          isDirect,
          directKind,
          text: textPreview,
        });

        const sleep = await metaSleepGate({
          chatId,
          formatted: fm,
          isDirect,
          layer: layerDec.layer === 'L1_CALLBACK' ? 'L1' : layerDec.layer,
          update: update,
          messageId,
        });
        if (sleep === 'silent' || sleep === 'queued') {
          logger.info({ chatId, messageId, sleep, layer: layerDec.layer }, 'Meta path: asleep');
          // Nyat Trench · L0 与睡眠的接口。
          //
          // 论文 §三 机制二里 P 的定义是"想说而未说出口的冲动存量"。睡眠时段 bot
          // 读得到每一条消息却说不了——那正是 P 该积累的时刻，而此前这整段积累
          // 完全不存在。结果就是醒来时 P=0，bot 像什么都没发生过一样。而人是反过
          // 来的：睡一觉错过一整场对话，醒来头几句话是密的、急的，然后才平缓。
          //
          // 这里只做一件事：把"读到但没法回"记成 0.5 的气压。
          // 醒来后多不多说，仍由模型在 Frame 里自己判断——宿主不替它决定。
          //
          // **对所有人类消息计，不只是 queued 的。** 第一版只对 queued 触发，
          // 实测命中率 13/1896 = 0.7%——因为睡眠门用一条硬规则
          //（`layer==='L2' && !isDirect → silent`）预先判定"这条不值得补看"。
          // 但"睡着的时候预先判定醒来会想回哪条"本身就是规则引擎在替模型做判断，
          // 而这个项目的立场是把这类判断交回给模型。所以改按消息本身算，
          // 让 P 反映"我错过了多少",而不是"规则觉得我该错过多少"。
          if (env().TRENCH_SLEEP_PULSE_ENABLED && !fm.isBot) {
            trackIngressTask(import('../../nyatos/trench.js')
              .then(({ pulseForUnheard }) => pulseForUnheard(chatId, 0.5))
              .catch(() => { /* 非关键路径：观测失败不影响睡眠排程 */ }));
            // 定向债：同一个动作再按**发送者**记一笔。标量 P 管速率（不变），
            // 这本账管方向——醒来知道该对谁说。评审 3：无方向的积压醒来后只被
            // 半衰期压平（时钟驱动），有方向则被"还债"驱动（闭环驱动）。
            if (fm.uid > 0) {
              trackIngressTask(import('../../nyatos/debt.js')
                .then(({ oweFor }) => oweFor(chatId, fm.uid, 0.5))
                .catch((err) => logger.warn({ err, chatId, uid: fm.uid }, 'trench debt: record failed')));
            } else {
              logger.warn({ chatId }, 'trench debt: skipped, fm.uid not > 0');
            }
          }
          // 睡眠记 'asleep' 而不是 'silent'：实测睡眠占 silent 的 15%，
          // 混在一起会让"心流否决率"虚高——那不是心流的决定，是作息。
          noteLiveOutcome('asleep');
          return 'done';
        }

        // Passive group chat: Heart decides是否插话 → 升 L1 再进 Meta。
        // Heart 本身就是 gate（含 cooldown/engagement/wait/pass），放行后
        // 不再跑 Meta timing——否则会和 Heart 双重否决、把已批准的插话掐掉。
        // Direct/L0 仍直通 Meta；HEART 关时保持旧 L2 硬丢。
        //
        // Same-speaker burst: 正在回这个人的 L0 / CodeAct 占线时，后续无 @ 气泡
        // 也升 L0（否则 Heart busy 会把「钱包还有多少」整句丢掉）。
        if (!isDirect && layerDec.layer !== 'L0' && userId && userId > 0) {
          try {
            const { shouldForceSameSpeakerL0, markSpeakerBurst } = await import(
              '../../meta/speaker-burst.js'
            );
            const scopedFollowup = !!fm.pendingIntent && (await import('../../meta/global-state.js')).getGlobalState()
              .listTasks(chatId).some(task => task.targetUserId === userId
                && !!task.pendingIntent
                && (task.messageThreadId ?? 0) === (fm.messageThreadId ?? 0)
                && task.pendingIntent?.laneKey === fm.pendingIntent?.laneKey
                && task.pendingIntent?.intentId === fm.pendingIntent?.intentId
                && ['queued', 'running', 'waiting_user'].includes(task.status) && Date.now() - task.createdAt < 180_000);
            if (scopedFollowup && await shouldForceSameSpeakerL0(chatId, userId)) {
              await getAttentionAccumulator().ingestAsync({ pendingIntent: fm.pendingIntent,
                chatId,
                layer: 'L0',
                reason: 'same_speaker_burst',
                messageId,
                userId,
                textPreview,
                pressure: 100,
                messageThreadId: fm.messageThreadId,
                cognitiveAnchorEventId,
                payload: {
                  username: fm.username || undefined,
                  fullName: fm.fullName || undefined,
                  ...(fm.replyTo
                    ? {
                        replyTo: {
                          messageId: fm.replyTo.messageId,
                          uid: fm.replyTo.uid,
                          fullName: fm.replyTo.fullName,
                          textSnippet: (fm.replyTo.textSnippet ?? '').slice(0, 200),
                        },
                      }
                    : {}),
                },
              });
              await markSpeakerBurst(chatId, userId);
              logger.info(
                { chatId, messageId, uid: userId },
                'Meta attention ingested (same_speaker_burst)',
              );
              // 入账：这条消息**没有问过心流**就被强制摄进 attention。
              //
              // 不记的后果（2026-09-19 实测）：近 24h 有约 401 个绕过事件
              // （same_speaker_burst 279 + post-task 122）从未进 live_outcome 账本，
              // 占决策事件约 23%。于是任何基于 social_prediction 的对照分析都会
              //  systematically 漏掉"绕过心流的那部分"——而 Phase 1 要测的恰恰是
              // "判定点 vs 心流"，漏掉它等于把要测的对象排除在样本外。
              noteLiveOutcome('intercepted');
              return 'done';
            }
          } catch (err) {
            logger.debug({ err, chatId, messageId }, 'same_speaker_burst check failed — Heart path');
          }
        }

        if (!isDirect && layerDec.layer !== 'L0') {
          const passive = await evaluateMetaPassiveGate(chatId, fm);
          if (passive.verdict === 'silence') {
            logger.info({ chatId, messageId, layer: layerDec.layer, reason: passive.reason }, 'Meta path: passive gate silence');
            noteLiveOutcome('silent');
            return 'done';
          }
        }

        // Timing gate — direct/L0 bypass; passive messages keep physical pacing here.
        try {
          const { evaluateMetaTiming } = await import('../../meta/timing-adapter.js');
          const timing = await evaluateMetaTiming({
            chatId,
            formatted: fm,
            isDirect,
            layer: layerDec.layer,
            directKind,
            cognitiveAnchorEventId,
          });
          if (timing.verdict === 'silence') {
            logger.info(
              { chatId, messageId, layer: layerDec.layer, reason: timing.reason },
              'Meta path: timing gate silence',
            );
            noteLiveOutcome(/^(wait|defer):/.test(timing.reason) ? 'wait' : 'silent');
            return 'done';
          }
        } catch (err) {
          logger.warn({ err, chatId }, 'Meta timing gate failed — fail-open to Attention');
        }

        // Typing starts at CodeAct (executor heartbeat), not here — coalesce may
        // hold L0/L1 for META_L0_COALESCE_MS and premature typing looks stuck.

        const basePressure =
          layerDec.layer === 'L0' ? 100 : layerDec.layer === 'L1' ? 60 : 30;
        // 定向债 → 注意力权重（论文 §九·补六 实验 B，TRENCH_DEBT_ATTENTION_ENABLED）。
        //
        // 实测：债在 Frame 里被呈现，而醒来后 28 个债主、10 个在场发言、0 次被选。
        // 也就是"被看见但不进选择"。这一条把债接到**选择侧**——来自债主的人类消息
        // 在累加时获得固定压力加成。它是宿主侧的确定性加权：不改模型、不删机制、
        // 可单独 revert；关掉时行为与上一版完全一致。
        let debtBoost = 0;
        if (env().TRENCH_DEBT_ATTENTION_ENABLED === true && Number.isSafeInteger(userId ?? 0) && (userId ?? 0) > 0) {
          const owed = await import('../../nyatos/debt.js')
            .then((m) => m.owedTo(chatId, userId ?? 0))
            .catch(() => 0);
          if (owed > 0) debtBoost = env().TRENCH_DEBT_ATTENTION_BOOST;
        }
        await getAttentionAccumulator().ingestAsync({ pendingIntent: fm.pendingIntent,
          chatId,
          layer: layerDec.layer,
          reason: layerDec.reason,
          messageId,
          userId,
          textPreview,
          pressure: basePressure + (layerDec.pressureBoost ?? 0) + debtBoost,
          messageThreadId: fm.messageThreadId,
          cognitiveAnchorEventId,
          payload: {
            username: fm.username || undefined,
            fullName: fm.fullName || undefined,
            ...(fm.replyTo
              ? {
                  replyTo: {
                    messageId: fm.replyTo.messageId,
                    uid: fm.replyTo.uid,
                    fullName: fm.replyTo.fullName,
                    textSnippet: (fm.replyTo.textSnippet ?? '').slice(0, 200),
                  },
                }
              : {}),
          },
        });
        if (layerDec.layer === 'L0' && userId && userId > 0 && chatId < 0) {
          try {
            const { markSpeakerBurst } = await import('../../meta/speaker-burst.js');
            await markSpeakerBurst(chatId, userId);
          } catch {
            /* non-critical */
          }
        }
        logger.info({ chatId, messageId, layer: layerDec.layer }, 'Meta attention ingested');
        // 这条路径**不问心流**（L0 / direct / timing gate 放行后）直接进 attention。
        // 与 same_speaker_burst、post-task 并列，是绕过心流的第三条/第四条路径。
        // 不记的后果同上：join 缺样本。记 'intercepted' ——被拦下未经心流裁决，
        // 由更便宜的确定性层直接放行。
        noteLiveOutcome('intercepted');
        return 'done';
      };

      // Vision/sticker off the grammY hot path — ingest text first when media-heavy.
      if (messageHasMedia(formatted)) {
        trackIngressTask((async () => {
          try {
            const { processMedia } = await import('../../pipeline/stages/media.js');
            await processMedia(formatted, chatId);
          } catch (err) {
            logger.debug({ err, chatId }, 'Meta path: deferred processMedia failed');
          }
          await finishMeta(formatted);
        })());
        return;
      }

      await finishMeta(formatted);
      return;
    }
  }

  logger.warn({ chatId, messageId }, 'Message escaped Meta ingress; dropped instead of entering retired pipeline');
}

export function registerMessageHandlers(bot: Bot): void {
  bot.on('message', handleUpdate);
  bot.on('edited_message', handleUpdate);
  bot.on('channel_post', handleUpdate);
  bot.on('edited_channel_post', handleUpdate);
}

async function handleUpdate(ctx: Context): Promise<void> {
  // Telegram identifiers fit in 52 bits. Reserved internal IDs only enter via
  // the authenticated platform gateway, never from a Telegram update.
  const msg = ctx.message ?? ctx.editedMessage ?? ctx.channelPost ?? ctx.editedChannelPost;
  if (msg && [msg.chat.id, msg.from?.id, msg.message_id].some(id => id !== undefined && isPlatformInternalId(id))) {
    logger.warn('Rejected Telegram update with reserved platform identifier');
    return;
  }
  await ingestChatUpdate(ctx.update);
}
