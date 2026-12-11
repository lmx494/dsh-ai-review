/**
 * dsh-ai-review 客户端半边：审查记录面板。
 *
 * 挂载点：conversation.composer.dock（输入框上方）+ sidebar.footer.action。
 * 视图：列表（每次审查的结论、条数、采纳情况）→ 详情（服务端用 renderRecordCard 拼好的记录卡片）。
 * 纪律：fail-open；浮层挂 document.body；列表项可删除（带确认），其余只读。
 */
window.__ModuleLoader__.load({
  id: 'dsh-ai-review',
  factory: function (require) {
    var module = { exports: {} }
    var React = require('react')
    var h = React.createElement
    // react-dom 由宿主 staticModules 暴露（见宿主 qJ() 注册表）。用 createPortal 把
    // 浮层挂到 document.body，避免插槽祖先的 transform 把 position:fixed 困在底部。
    var ReactDOM
    try { ReactDOM = require('react-dom') } catch (e) { ReactDOM = null }

    var API = '/ai-review/api'
    var inject = ['slots']

    var VERDICT_LABEL = {
      approve: '通过',
      approve_with_changes: '通过，建议修改',
      request_changes: '需要修改',
    }

    /* ------------------------------------------------------------ 样式 */

    var CSS = [
      '.dsvar-btn{display:inline-flex;align-items:center;gap:5px;cursor:pointer;',
      'border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));border-radius:8px;',
      'background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-secondary,#3d5470);',
      'font-size:12px;line-height:22px;padding:0 8px;white-space:nowrap}',
      '.dsvar-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}',
      '#dsvar-root{position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483000;display:none}',
      '#dsvar-root.on{display:block}',
      '.dsvar-mask{position:absolute;left:0;top:0;right:0;bottom:0;background:rgba(12,20,30,.28)}',
      '.dsvar-panel{position:absolute;left:50%;top:6vh;transform:translateX(-50%);width:min(760px,94vw);max-height:82vh;',
      'display:flex;flex-direction:column;box-sizing:border-box;background:var(--dsw-alias-bg-overlay,#fff);',
      'color:var(--dsw-alias-label-primary,#16283c);border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.16));',
      'border-radius:12px;box-shadow:0 20px 52px rgba(0,0,0,.26);overflow:hidden;font-size:13px}',
      '.dsvar-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08))}',
      '.dsvar-title{font-weight:600;font-size:14px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsvar-act{cursor:pointer;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));border-radius:6px;',
      'background:transparent;color:inherit;font-size:12px;padding:3px 10px;white-space:nowrap}',
      '.dsvar-act:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}',
      '.dsvar-body{overflow:auto;padding:10px 12px 14px}',
      '.dsvar-tip{padding:18px;font-size:12px;color:var(--dsw-alias-label-tertiary,#5b7288);line-height:1.8}',
      '.dsvar-item{border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.1));border-radius:10px;padding:10px 12px;',
      'cursor:pointer;margin-bottom:8px;background:var(--dsw-alias-bg-layer-1,transparent)}',
      '.dsvar-item:hover{border-color:var(--dsw-alias-border-l2,rgba(0,0,0,.26));background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.03))}',
      '.dsvar-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.dsvar-goal{flex:1;min-width:0;font-weight:600;word-break:break-word}',
      '.dsvar-meta{font-size:11px;color:var(--dsw-alias-label-tertiary,#5b7288);margin-top:5px;display:flex;gap:10px;flex-wrap:wrap}',
      '.dsvar-badge{font-size:10px;border-radius:4px;padding:1px 6px;background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));',
      'color:var(--dsw-alias-label-secondary,#3d5470);white-space:nowrap}',
      '.dsvar-badge.warn{background:rgba(226,148,32,.15);color:#a86713}',
      '.dsvar-badge.ok{background:rgba(47,111,237,.12);color:#2f6fed}',
      '.dsvar-view{white-space:pre-wrap;word-break:break-word;line-height:1.75;font-size:12.5px;',
      'font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}',
      '.dsvar-view strong{font-weight:700}',
      '.dsvar-del{cursor:pointer;border:none;background:transparent;color:var(--dsw-alias-label-tertiary,#5b7288);',
      'font-size:11px;padding:2px 6px;border-radius:6px;white-space:nowrap}',
      '.dsvar-del:hover{background:rgba(208,72,63,.12);color:#d0483f}',
      '.dsvar-del-arm{background:rgba(208,72,63,.14);color:#d0483f;font-weight:600}',
    ].join('')

    function injectCss() {
      try {
        if (document.getElementById('dsvar-style')) return
        var s = document.createElement('style')
        s.id = 'dsvar-style'
        s.textContent = CSS
        document.head.appendChild(s)
      } catch (e) { /* fail-open */ }
    }

    /* ------------------------------------------------------------ 数据 */

    async function api(path) {
      var res = await fetch(API + path, { headers: { accept: 'application/json' } })
      var body = await res.json().catch(function () { return {} })
      if (!res.ok || body.ok === false) throw new Error(body.error || ('HTTP ' + res.status))
      return body
    }

    async function apiPost(path, payload) {
      var res = await fetch(API + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload || {}),
      })
      var body = await res.json().catch(function () { return {} })
      if (!res.ok || body.ok === false) throw new Error(body.error || ('HTTP ' + res.status))
      return body
    }

    /* ------------------------------------------------------------ 文本渲染
     * 记录卡片是纯文本（含 **粗体** 标记）。逐行解析成 React 元素，不碰 innerHTML，
     * 避免把记录里的模型输出当 HTML 注入。
     */
    function renderBold(line, key) {
      var parts = String(line).split('**')
      if (parts.length === 1) return line
      return parts.map(function (seg, i) {
        return i % 2 ? h('strong', { key: i }, seg) : seg
      })
    }

    function renderCardText(text) {
      return String(text || '').split(/\r?\n/).map(function (line, i) {
        return h('div', { key: i }, line ? renderBold(line, i) : ' ')
      })
    }

    /* ------------------------------------------------------------ 面板 */

    function Panel(props) {
      var state = React.useState(null)
      var setState = state[1]
      var s = state[0] || { mode: 'list', records: [], detail: null, loading: false, error: '' }

      function patch(p) {
        setState(function (prev) {
          return Object.assign({}, prev || { mode: 'list', records: [], detail: null, loading: false, error: '' }, p)
        })
      }

      async function loadList() {
        patch({ loading: true, error: '' })
        try {
          var body = await api('/records')
          patch({ loading: false, records: body.records || [] })
        } catch (e) {
          patch({ loading: false, error: String(e && e.message || e) })
        }
      }

      async function openDetail(id) {
        patch({ mode: 'detail', loading: true, error: '', detail: null })
        try {
          var body = await api('/record?id=' + encodeURIComponent(id))
          patch({ loading: false, detail: body })
        } catch (e) {
          patch({ loading: false, error: String(e && e.message || e) })
        }
      }

      // 两步内联确认：不依赖 window.confirm（部分宿主 webview 禁用原生对话框，confirm 会
      // 永远返回 undefined 导致删不掉）。点一次进入待确认态，再点才真正删除。
      var pendingState = React.useState('')
      var pendingDel = pendingState[0]
      var setPendingDel = pendingState[1]

      function onDelete(id) {
        if (pendingDel === id) {
          setPendingDel('')
          doDelete(id)
        } else {
          setPendingDel(id)
        }
      }

      async function doDelete(id) {
        try {
          await apiPost('/records/delete', { id: id })
          if (s.mode === 'detail') patch({ mode: 'list', detail: null, loading: false })
          await loadList()
        } catch (e) {
          patch({ loading: false, error: String(e && e.message || e) })
        }
      }

      React.useEffect(function () { loadList() }, [])

      var body
      if (s.error) {
        body = h('div', { className: 'dsvar-tip' }, '读取失败：' + s.error)
      } else if (s.loading && !s.records.length) {
        body = h('div', { className: 'dsvar-tip' }, '加载中…')
      } else if (s.mode === 'detail' && s.detail) {
        body = h('div', { className: 'dsvar-view' }, renderCardText(s.detail.view))
      } else if (!s.records.length) {
        body = h('div', { className: 'dsvar-tip' }, '还没有审查记录。')
      } else {
        body = s.records.map(function (r) {
          var adopted = r.adopted || {}
          var badges = []
          if (adopted.fixed) badges.push(h('span', { className: 'dsvar-badge ok', key: 'f' }, '已改 ' + adopted.fixed))
          if (adopted.not_fixed) badges.push(h('span', { className: 'dsvar-badge', key: 'n' }, '未改 ' + adopted.not_fixed))
          if (adopted.disputed) badges.push(h('span', { className: 'dsvar-badge', key: 'd' }, '异议 ' + adopted.disputed))
          if (adopted.missing) badges.push(h('span', { className: 'dsvar-badge warn', key: 'm' }, '未声明 ' + adopted.missing))
          if (r.needs_human) badges.push(h('span', { className: 'dsvar-badge warn', key: 'h' }, '待复核 ' + r.needs_human))
          if (!r.adopted) badges.push(h('span', { className: 'dsvar-badge', key: 'x' }, '未声明'))
          return h('div', {
            className: 'dsvar-item',
            key: r.id,
            onClick: function () { openDetail(r.id) },
          },
          h('div', { className: 'dsvar-row' },
            h('span', { className: 'dsvar-goal' }, r.goal || '(无目标)'),
            h('span', { className: 'dsvar-badge' }, VERDICT_LABEL[r.verdict] || r.verdict || '?'),
            h('button', {
              className: pendingDel === r.id ? 'dsvar-del dsvar-del-arm' : 'dsvar-del',
              title: pendingDel === r.id ? '再点一次确认删除（不可恢复）' : '删除这条审查记录',
              onClick: function (e) { e.stopPropagation(); onDelete(r.id) },
            }, pendingDel === r.id ? '确认删除' : '删除'),
          ),
          h('div', { className: 'dsvar-meta' },
            h('span', null, r.id),
            h('span', null, String(r.ts || '').replace('T', ' ').slice(0, 19)),
            h('span', null, r.model || ''),
            h('span', null, r.findings + ' 条问题' + (r.withdrawn ? ' · 撤销 ' + r.withdrawn : '')),
            badges,
          ))
        })
      }

      var title = s.mode === 'detail' && s.detail
        ? s.detail.review_id
        : '审查记录' + (s.records.length ? '（' + s.records.length + '）' : '')
      var actions = []
      if (s.mode === 'detail') {
        // 详情加载阶段 detail 为 null（见 openDetail），此时不渲染删除按钮，避免读空指针
        if (s.detail) {
          actions.push(h('button', {
            className: pendingDel === s.detail.review_id ? 'dsvar-del dsvar-del-arm' : 'dsvar-del',
            key: 'del',
            onClick: function () { onDelete(s.detail.review_id) },
          }, pendingDel === s.detail.review_id ? '确认删除' : '删除'))
        }
        actions.push(h('button', { className: 'dsvar-act', key: 'back', onClick: function () { patch({ mode: 'list', detail: null }) } }, '返回'))
      }
      actions.push(h('button', { className: 'dsvar-act', key: 'reload', onClick: loadList }, '刷新'))
      actions.push(h('button', { className: 'dsvar-act', key: 'close', onClick: props.onClose }, '关闭'))

      var overlay = h('div', { id: 'dsvar-root', className: 'on' },
        h('div', { className: 'dsvar-mask', onClick: props.onClose }),
        h('div', { className: 'dsvar-panel', onClick: function (e) { e.stopPropagation() } },
          h('div', { className: 'dsvar-head' },
            h('span', { className: 'dsvar-title' }, title),
            actions,
          ),
          h('div', { className: 'dsvar-body' }, body),
        ))
      // 挂到 body：让 position:fixed 相对视口，面板居中 + 遮罩全屏，不再被插槽容器困在底部。
      return ReactDOM && ReactDOM.createPortal ? ReactDOM.createPortal(overlay, document.body) : overlay
    }

    /* ------------------------------------------------------------ 挂载 */

    function Trigger() {
      var open = React.useState(false)
      var isOpen = open[0]
      var setOpen = open[1]

      return h(React.Fragment, null,
        h('button', {
          className: 'dsvar-btn',
          title: '查看审查记录',
          onClick: function () { setOpen(true) },
        }, '审查记录'),
        isOpen ? h(Panel, { onClose: function () { setOpen(false) } }) : null,
      )
    }

    var applied = false

    function apply(ctx) {
      if (applied) return
      applied = true
      injectCss()
      ;[
        { name: 'conversation.composer.dock', id: 'dsvar-dock', order: 20 },
        { name: 'sidebar.footer.action', id: 'dsvar-foot', order: 5 },
      ].forEach(function (m) {
        try {
          ctx.slots.inject(m.name, function () {
            try {
              ctx.slots.register({ name: m.name, id: m.id, order: m.order }, function () { return h(Trigger, {}) })
            } catch (e) { /* 插槽不存在就跳过 */ }
          })
        } catch (e) { /* 同上 */ }
      })
    }

    module.exports = { inject: inject, apply: apply }
    return module.exports
  },
})
