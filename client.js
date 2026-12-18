/**
 * Client half of the DSML recovery guard.
 *
 * Registers an inline Chat node for each DSML block that the Host converted
 * into structured tool calls. The first synthesized call of a conversion has
 * a `call_dsml_<batch>_0` id, so the node is anchored at that conversion's
 * `tool/call` event, at the same level as thinking and tool-call rows.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-plugin-dsml-guard',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement

    const NS = 'dsmlGuard'
    const CONVERTED_KIND = 'dsml-converted'
    const ID_PREFIX = 'call_dsml_'
    const EN = {
      converted: 'DSML converted',
      hint: 'DeepSeek DSML tool-call markup was converted into a structured tool call.',
    }
    const ZH = {
      converted: 'DSML已转换',
      hint: 'DeepSeek DSML 工具调用标记已转换为结构化工具调用并执行。',
    }

    const styles = {
      row: {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: '12px',
        lineHeight: 1.5,
        padding: '2px 0',
      },
      icon: { flex: '0 0 auto', width: '14px', height: '14px' },
    }

    /**
     * Whether a call id marks the first synthesized call of one conversion.
     * @param value - call id from a tool/call event or tool-call block.
     * @returns whether the conversion marker should be anchored there.
     */
    function isConversionHead(value) {
      return typeof value === 'string' && value.startsWith(ID_PREFIX) && value.endsWith('_0')
    }

    /**
     * Build the conversation definition for the inline marker.
     * @returns the ConversationNodeDefinition consumed by uiConversation.events.
     */
    function makeDefinition() {
      return {
        kind: CONVERTED_KIND,
        target: 'chat',
        match: event => {
          if (event?.type !== 'tool/call') return null
          const callId = event.data?.callId
          if (!isConversionHead(callId)) return null
          return { id: String(callId), role: 'start' }
        },
        start: () => ({}),
        buildViewNode: context => {
          if (context?.start === undefined) return null
          return {
            key: context.key,
            kind: CONVERTED_KIND,
            id: context.id,
            target: 'chat',
            anchorSeq: context.start.event.seq,
            location: context.start.location,
            visibility: 'visible',
            data: {},
          }
        },
      }
    }

    return {
      inject: ['slots', 'locale', 'uiConversation'],

      /**
       * Register the inline event definition, locale dictionary and renderer.
       * @param ctx - Client root context.
       */
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }), 'dsml-guard: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.uiConversation.events.register(makeDefinition()), 'dsml-guard: conversation definition')

        function DsmlConvertedNode() {
          return h(
            'div',
            { className: 'dsh-dsml-node', role: 'status', title: t('hint'), style: styles.row },
            h(
              'svg',
              {
                style: styles.icon,
                viewBox: '0 0 16 16',
                fill: 'none',
                stroke: 'currentColor',
                strokeWidth: '1.4',
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
                'aria-hidden': 'true',
              },
              h('path', { d: 'M2.5 5.5h10l-2.5-2.5' }),
              h('path', { d: 'M13.5 10.5h-10l2.5 2.5' }),
            ),
            h('span', null, t('converted')),
          )
        }

        ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
          name: 'conversation.chat.node',
          key: CONVERTED_KIND,
          locale: NS,
        }, DsmlConvertedNode))
      },
    }
  },
})
