const XmlBuilder = require('./xmlbuilder');
const TTSService = require('./ttsService');
const dbPool = require('../config/db');
const logger = require('pino')();

function getVarWithFallback(obj, key) {
    if (!obj || typeof obj !== 'object') return undefined;
    if (obj[key] !== undefined) return obj[key];

    const lowerKey = key.toLowerCase();
    for (const k of Object.keys(obj)) {
        if (k.toLowerCase() === lowerKey) return obj[k];
    }

    const match = key.match(/^(?:var|variable|custom_|custom|v)[_\s]*(\d+)$/i);
    if (match) {
        const idx = match[1];
        for (const k of Object.keys(obj)) {
            const kMatch = k.match(/^(?:var|variable|custom_|custom|v)[_\s]*(\d+)$/i);
            if (kMatch && kMatch[1] === idx) return obj[k];
        }
    }
    return undefined;
}

class FlowEngine {
    /**
     * @param {{ nodes: Array, edges: Array }} graphJson - Graph-based flow definition
     */
    constructor(graphJson) {
        this.nodeMap = new Map();
        this.edgeMap = new Map();

        if (typeof graphJson === 'string') {
            try {
                graphJson = JSON.parse(graphJson);
            } catch (e) {
                logger.error({ err: e }, 'Failed to parse graphJson string in FlowEngine constructor');
                graphJson = {};
            }
        }

        const nodes = (graphJson && Array.isArray(graphJson.nodes)) ? graphJson.nodes : [];
        const edges = (graphJson && Array.isArray(graphJson.edges)) ? graphJson.edges : [];

        // Build O(1) lookup maps
        for (const node of nodes) {
            this.nodeMap.set(node.id, node);
        }
        for (const edge of edges) {
            if (!this.edgeMap.has(edge.from)) {
                this.edgeMap.set(edge.from, []);
            }
            this.edgeMap.get(edge.from).push(edge);
        }
    }

    // ──────────────────────────────────────────────
    //  Core Execution
    // ──────────────────────────────────────────────

    /**
     * Traverse the graph from currentNodeId, process input, return XML + nextNodeId.
     * @param {string} currentNodeId
     * @param {string|null} input - DTMF or speech input from gateway
     * @param {object} context - { transId, callId, variables }
     */
    async execute(currentNodeId, input, context) {
        const node = this.nodeMap.get(currentNodeId);
        if (!node) {
            logger.error(this._getLogCtx(context, { currentNodeId }), 'Node not found in graph');
            return { xml: XmlBuilder.rel(context ? context.transId : null, context ? context.callId : null), nextNodeId: null };
        }

        // Track the previous interactive source node for dynamic repeat routing
        if (node.type !== 'ivr_match_key' && node.type !== 'repeat' && node.type !== 'start') {
            context._lastInteractiveNodeId = node.id;
        }

        // Delegate to type-specific handler
        const handler = this._getHandler(node.type);
        if (!handler) {
            logger.error(this._getLogCtx(context, { type: node.type, nodeId: node.id }), 'No handler for node type');
            return { xml: XmlBuilder.rel(context ? context.transId : null, context ? context.callId : null), nextNodeId: null };
        }

        logger.info(this._getLogCtx(context, { nodeId: node.id, nodeType: node.type, input: input !== null && input !== undefined ? String(input) : null }), 'FlowEngine executing node');

        return await handler.call(this, node, input, context);
    }

    _getHandler(type) {
        const handlers = {
            'start': this._handleStart,
            'ivr_menu': this._handleIvrMenu,
            'ivr_match_key': this._handleIvrMatchKey,
            'play': this._handlePlay,
            'keypress': this._handleKeypress,
            'speech': this._handleSpeech,
            'dial': this._handleDial,
            'call_patch': this._handleCallPatch,
            'api': this._handleApi,
            'choice': this._handleChoice,
            'repeat': this._handleRepeat,
            'jump': this._handleJump,
            'voicemail': this._handleVoicemail,
            'sms': this._handleSms,
            'email': this._handleEmail,
            'date_time': this._handleDateTime,
            'hangup': this._handleHangup,
        };
        return handlers[type] || null;
    }

    // ──────────────────────────────────────────────
    //  Edge Traversal
    // ──────────────────────────────────────────────

    /**
     * Find target nodeIds by following the edge from `fromId` on port `port`.
     * Supports returning multiple parallel edges.
     */
    _followEdge(fromId, port, matchKey) {
        const edges = this.edgeMap.get(fromId) || [];

        if (port === 'match' && matchKey !== undefined) {
            for (const edge of edges) {
                if (edge.fromPort === port) {
                    const targetNode = this.nodeMap.get(edge.to);
                    if (targetNode && targetNode.type === 'ivr_match_key' && targetNode.config.key === matchKey) {
                        return edge.to;
                    }
                }
            }
        }

        const matchingEdges = edges.filter(e => e.fromPort === port);
        if (matchingEdges.length === 0) return null;

        if (matchingEdges.length > 1) {
            // Prioritize non-hangup target nodes if stale/duplicate hangup edges exist on the same port
            const nonHangupEdge = matchingEdges.find(e => {
                const targetNode = this.nodeMap.get(e.to);
                return targetNode && targetNode.type !== 'hangup';
            });
            if (nonHangupEdge) {
                return nonHangupEdge.to;
            }
        }

        return matchingEdges[0].to;
    }

    /**
     * Find all target nodeIds on a port for parallel edge resolution.
     */
    _followAllEdges(fromId, port) {
        const edges = this.edgeMap.get(fromId) || [];
        const targets = [];
        for (const edge of edges) {
            if (edge.fromPort === port) {
                targets.push(edge.to);
            }
        }
        return targets;
    }

    /**
     * Chase passthrough nodes until we hit one that produces XML.
     * Handles parallel edges by executing passthrough side-effects (like SMS/webhook) asynchronously.
     */
    async _resolvePassthrough(nodeId, context, depth) {
        if (!nodeId || depth > 20) {
            return { xml: XmlBuilder.rel(context.transId, context.callId), nextNodeId: null };
        }

        // Check if there are multiple parallel edges coming out of this node
        const allTargetIds = this._followAllEdges(nodeId, 'out');
        if (allTargetIds.length > 1) {
            let primaryResult = null;
            for (const targetId of allTargetIds) {
                const targetNode = this.nodeMap.get(targetId);
                if (!targetNode) continue;

                if (targetNode.type === 'sms' || targetNode.type === 'webhook' || targetNode.type === 'db_save') {
                    // Trigger passthrough side-effect asynchronously
                    this.execute(targetId, null, context).catch(err => {
                        logger.error({ err, nodeId: targetId }, 'Error executing parallel passthrough side-effect');
                    });
                } else if (!primaryResult) {
                    primaryResult = await this.execute(targetId, null, context);
                }
            }
            if (primaryResult) return primaryResult;
        }

        const node = this.nodeMap.get(nodeId);
        if (!node) {
            return { xml: XmlBuilder.rel(context.transId, context.callId), nextNodeId: null };
        }

        return await this.execute(nodeId, null, context);
    }

    // ──────────────────────────────────────────────
    //  Tier 1: Core IVR Handlers
    // ──────────────────────────────────────────────

    /** start — passthrough, follow `out` edge */
    async _handleStart(node, input, context) {
        const nextId = this._followEdge(node.id, 'out');
        return await this._resolvePassthrough(nextId, context, 0);
    }

    /**
     * ivr_menu — On first entry (input=null): generate play XML with TTS/file.
     *            On input: match key → ivr_match_key child → follow its `out` edge.
     */
    async _handleIvrMenu(node, input, context) {
        const cfg = node.config;

        // Input received — route to matching key
        if (input !== null && input !== undefined) {
            const inputStr = String(input);

            if (cfg.keysToMatch && cfg.keysToMatch.includes(inputStr)) {
                // Follow the match edge to the correct ivr_match_key node
                const matchNodeId = this._followEdge(node.id, 'match', inputStr);
                if (matchNodeId) {
                    return await this._resolvePassthrough(matchNodeId, context, 0);
                }
            }

            // Timeout / No Response
            if (inputStr === '') {
                let noRespId = this._followEdge(node.id, 'noResponse');
                if (!noRespId) noRespId = this._followEdge(node.id, 'noMatch');
                if (!noRespId) noRespId = this._followEdge(node.id, 'out');
                if (noRespId) return await this._resolvePassthrough(noRespId, context, 0);
            } else {
                // Invalid DTMF key pressed -> No Match
                let noMatchId = this._followEdge(node.id, 'noMatch');
                if (!noMatchId) noMatchId = this._followEdge(node.id, 'noResponse');
                if (!noMatchId) noMatchId = this._followEdge(node.id, 'out');
                if (noMatchId) return await this._resolvePassthrough(noMatchId, context, 0);
            }

            // Fallback: hang up if no edges exist in flow graph
            return { xml: XmlBuilder.rel(context ? context.transId : null, context ? context.callId : null), nextNodeId: null };
        }

        // First entry — generate play XML
        const resolvedNode = this._resolveNodeConfig(node, context);
        await this._generateTtsAudioFlow(resolvedNode);
        const xml = XmlBuilder.fromGraphNode(context.transId, context.callId, resolvedNode, context);
        return { xml, nextNodeId: node.id }; // Stay on this node, wait for playdone
    }

    /** ivr_match_key — passthrough, follow `out` edge */
    async _handleIvrMatchKey(node, input, context) {
        const nextId = this._followEdge(node.id, 'out');
        return await this._resolvePassthrough(nextId, context, 0);
    }

    /**
     * play — On first entry (input=null): generate play XML.
     *         On playdone (input provided or ''): follow `out` edge.
     */
    async _handlePlay(node, input, context) {
        if (input !== null && input !== undefined) {
            // playdone received, follow out edge
            const nextId = this._followEdge(node.id, 'out');
            return await this._resolvePassthrough(nextId, context, 0);
        }
        // First entry — generate play XML (no bargein)
        const resolvedNode = this._resolveNodeConfig(node, context);
        await this._generateTtsAudioFlow(resolvedNode);
        const xml = XmlBuilder.fromGraphNode(context.transId, context.callId, resolvedNode, context);
        return { xml, nextNodeId: node.id };
    }

    /**
     * keypress — On first entry: play TTS prompt with bargein.
     *            On input: follow `response` if digits received, `noResponse` if empty.
     */
    async _handleKeypress(node, input, context) {
        if (input !== null && input !== undefined) {
            const inputStr = String(input);
            const cleanInput = inputStr.replace(/[#*]+$/g, '').trim();

            // Store captured value in context variables
            if (node.config.userInput && node.config.userInput.variableKey) {
                context.variables = context.variables || {};
                context.variables[node.config.userInput.variableKey] = cleanInput || inputStr;
            }

            if (cleanInput !== '' || inputStr !== '') {
                const nextId = this._followEdge(node.id, 'response');
                if (nextId) return await this._resolvePassthrough(nextId, context, 0);
            }
            let noRespId = this._followEdge(node.id, 'noResponse');
            if (!noRespId) noRespId = this._followEdge(node.id, 'noMatch');
            if (!noRespId) noRespId = this._followEdge(node.id, 'out');
            if (noRespId) return await this._resolvePassthrough(noRespId, context, 0);

            return { xml: XmlBuilder.rel(context ? context.transId : null, context ? context.callId : null), nextNodeId: null };
        }
        const resolvedNode = this._resolveNodeConfig(node, context);
        await this._generateTtsAudioFlow(resolvedNode);
        const xml = XmlBuilder.fromGraphNode(context.transId, context.callId, resolvedNode, context);
        return { xml, nextNodeId: node.id };
    }

    /** hangup — end the call */
    async _handleHangup(node, input, context) {
        return { xml: XmlBuilder.rel(context.transId, context.callId), nextNodeId: null };
    }

    // ──────────────────────────────────────────────
    //  Tier 2: Advanced Handlers
    // ──────────────────────────────────────────────

    /**
     * speech — Similar to keypress but for speech recognition.
     */
    async _handleSpeech(node, input, context) {
        if (input !== null && input !== undefined) {
            const inputStr = String(input);

            if (node.config.userInput && node.config.userInput.variableKey) {
                context.variables = context.variables || {};
                context.variables[node.config.userInput.variableKey] = inputStr;
            }

            if (inputStr !== '') {
                const nextId = this._followEdge(node.id, 'response');
                if (nextId) return await this._resolvePassthrough(nextId, context, 0);
            }
            const noRespId = this._followEdge(node.id, 'noResponse');
            if (noRespId) return await this._resolvePassthrough(noRespId, context, 0);

            return { xml: XmlBuilder.rel(context.transId, context.callId), nextNodeId: null };
        }
        const resolvedNode = this._resolveNodeConfig(node, context);
        await this._generateTtsAudioFlow(resolvedNode);
        const xml = XmlBuilder.fromGraphNode(context.transId, context.callId, resolvedNode, context);
        return { xml, nextNodeId: node.id };
    }

    /**
     * dial — Generate a dial XML to an external number.
     *        On answer: follow `answer` edge.  On noAnswer: follow `noAnswer` edge.
     */
    async _handleDial(node, input, context) {
        if (input !== null && input !== undefined) {
            const inputStr = String(input);
            // 'answer' or 'noAnswer' will be passed as input from the handler
            if (inputStr === 'answer') {
                const nextId = this._followEdge(node.id, 'answer');
                if (nextId) return await this._resolvePassthrough(nextId, context, 0);
            }
            const noAnsId = this._followEdge(node.id, 'noAnswer');
            if (noAnsId) return await this._resolvePassthrough(noAnsId, context, 0);
            return { xml: XmlBuilder.rel(context.transId, context.callId), nextNodeId: null };
        }
        // Generate dial XML
        const resolvedNode = this._resolveNodeConfig(node, context);
        await this._generateTtsAudioFlow(resolvedNode);
        const xml = XmlBuilder.fromGraphNode(context.transId, context.callId, resolvedNode, context);
        return { xml, nextNodeId: node.id };
    }

    /**
     * call_patch — Similar to dial, patches call to another number.
     */
    async _handleCallPatch(node, input, context) {
        return await this._handleDial(node, input, context);
    }

    /**
     * Helper: Extract standard logging context (callId, transId, campaignId, flowId, callerId, dest, etc.)
     */
    _getLogCtx(context, extra = {}) {
        const vars = (context && context.variables) || {};
        const logObj = {};

        const transId = (context && context.transId) || vars.transId || vars.trans_id;
        if (transId) logObj.transId = transId;

        const callId = (context && context.callId) || vars.callId || vars.call_id;
        if (callId) logObj.callId = callId;

        const campaignId = (context && context.campaignId) || vars.campaignId || vars.campaign_id;
        if (campaignId) logObj.campaignId = campaignId;

        const flowId = (context && context.flowId) || vars.flowId || vars.flow_id;
        if (flowId) logObj.flowId = flowId;

        const callerId = (context && context.callerId) || context.from || vars.caller_id || vars.source;
        if (callerId) logObj.callerId = callerId;

        const dest = (context && context.dest) || context.to || vars.dest;
        if (dest) logObj.dest = dest;

        return Object.assign(logObj, extra);
    }

    /**
     * Helper: Resolve sender_id from database table `sender_id`
     * Search in `id` column and return `sender_id` string.
     */
    async _resolveSenderId(senderIdId) {
        if (!senderIdId) return null;
        try {
            const [rows] = await dbPool.query('SELECT sender_id FROM sender_id WHERE id = ?', [senderIdId]);
            if (rows && rows.length > 0 && rows[0].sender_id) {
                return rows[0].sender_id;
            }
        } catch (err) {
            logger.error({ err, senderIdId }, 'Failed to query sender_id from database table sender_id');
        }
        return null;
    }

    /**
     * Helper: Extract variable mappings into query, body, and header objects
     */
    _applyVariableMappings(cfg, context) {
        const mappings = Array.isArray(cfg.variableMappings) ? cfg.variableMappings : [];
        const queryParams = {};
        const bodyParams = {};
        const headerParams = {};

        for (const m of mappings) {
            if (!m || (!m.param && !m.key)) continue;
            const key = m.param || m.key;
            let val = '';
            if (m.sourceType === 'static' || (m.staticValue !== undefined && m.staticValue !== null && m.staticValue !== '')) {
                val = this._replace(String(m.staticValue), context);
            } else if (m.sourceKey) {
                val = getVarWithFallback(context.variables, m.sourceKey) || '';
            } else if (m.value !== undefined) {
                val = this._replace(String(m.value), context);
            }

            const target = (m.target || 'body').toLowerCase();
            if (target === 'query' || target === 'url') {
                queryParams[key] = val;
            } else if (target === 'header' || target === 'headers') {
                headerParams[key] = val;
            } else {
                bodyParams[key] = val;
            }
        }

        return { queryParams, bodyParams, headerParams };
    }

    /**
     * api — Passthrough. Execute HTTP request, route on match/noMatch.
     * Supports variableMappings for query parameters, headers, and request body.
     */
    async _handleApi(node, input, context) {
        const cfg = node.config || {};
        let url = this._replace(cfg.url, context);

        // Guard against empty / unconfigured URL
        if (!url || !url.trim()) {
            logger.warn(this._getLogCtx(context, { nodeId: node.id }), 'API node has no URL configured, bypassing API call');
            let nextId = this._followEdge(node.id, 'match');
            if (!nextId) nextId = this._followEdge(node.id, 'out');
            if (!nextId) nextId = this._followEdge(node.id, 'noMatch');
            if (nextId) return await this._resolvePassthrough(nextId, context, 0);
            return { xml: XmlBuilder.rel(context.transId, context.callId), nextNodeId: null };
        }

        const method = (cfg.requestType || cfg.method || 'GET').toUpperCase();
        const timeoutMs = (cfg.timeoutSec || 3) * 1000;

        const { queryParams, bodyParams, headerParams } = this._applyVariableMappings(cfg, context);

        // Append query parameters to URL if present
        if (Object.keys(queryParams).length > 0) {
            try {
                const urlObj = new URL(url.includes('://') ? url : `http://${url}`);
                for (const [qKey, qVal] of Object.entries(queryParams)) {
                    urlObj.searchParams.append(qKey, qVal);
                }
                url = urlObj.toString();
            } catch (e) {
                logger.warn(this._getLogCtx(context, { err: e, url }), 'Failed to format API query URL');
            }
        }

        const fetchOptions = { method };
        const headers = {};

        // Add configured headers
        if (cfg.headers && cfg.headers.length > 0) {
            for (const h of cfg.headers) {
                if (h && h.key) {
                    headers[this._replace(h.key, context)] = this._replace(h.value || '', context);
                }
            }
        }
        // Add mapped headers
        for (const [hKey, hVal] of Object.entries(headerParams)) {
            headers[hKey] = hVal;
        }
        fetchOptions.headers = headers;

        // Add body for POST/PUT/PATCH
        let bodyPayload = undefined;
        if (method !== 'GET' && method !== 'HEAD') {
            if (cfg.body) {
                let replacedBody = this._replace(cfg.body, context);
                if (Object.keys(bodyParams).length > 0) {
                    try {
                        const parsed = JSON.parse(replacedBody);
                        Object.assign(parsed, bodyParams);
                        bodyPayload = JSON.stringify(parsed);
                    } catch (e) {
                        bodyPayload = replacedBody;
                    }
                } else {
                    bodyPayload = replacedBody;
                }
            } else if (Object.keys(bodyParams).length > 0) {
                bodyPayload = JSON.stringify(bodyParams);
            }

            if (bodyPayload !== undefined) {
                fetchOptions.body = bodyPayload;
                if (!headers['Content-Type'] && !headers['content-type']) {
                    headers['Content-Type'] = 'application/json';
                }
            }
        }

        logger.info(this._getLogCtx(context, {
            nodeId: node.id,
            url,
            method,
            headers,
            requestBody: bodyPayload
        }), 'Executing API HTTP Request');

        const startTime = Date.now();
        const abortController = new AbortController();
        const timeoutId = setTimeout(() => abortController.abort(), timeoutMs);
        fetchOptions.signal = abortController.signal;

        let matched = false;
        let responseText = '';
        let responseStatus = 0;

        try {
            const response = await fetch(url, fetchOptions);
            clearTimeout(timeoutId);

            responseStatus = response.ok ? response.status : (response.status || 500);
            responseText = await response.text().catch(() => '');
            const durationMs = Date.now() - startTime;

            // Check response for matching values
            if (cfg.responseKey && cfg.responseValues && cfg.responseValues.length > 0) {
                try {
                    const data = JSON.parse(responseText);
                    const actualValue = data[cfg.responseKey];
                    matched = cfg.responseValues.some(rv => {
                        if (rv.responseType === 'value_match') return String(actualValue) === String(rv.value);
                        return false;
                    });
                    logger.info(this._getLogCtx(context, {
                        nodeId: node.id,
                        url,
                        status: responseStatus,
                        durationMs,
                        responseKey: cfg.responseKey,
                        actualValue,
                        matched,
                        responseSnippet: responseText.substring(0, 1000)
                    }), 'API response parsed and evaluated');
                } catch (parseErr) {
                    logger.warn(this._getLogCtx(context, { err: parseErr.message, nodeId: node.id, url, status: responseStatus, responseSnippet: responseText.substring(0, 1000) }), 'API response JSON parse failed');
                }
            } else {
                matched = response.ok;
                logger.info(this._getLogCtx(context, {
                    nodeId: node.id,
                    url,
                    status: responseStatus,
                    durationMs,
                    matched,
                    responseSnippet: responseText.substring(0, 1000)
                }), 'API request completed');
            }
        } catch (apiErr) {
            clearTimeout(timeoutId);
            const durationMs = Date.now() - startTime;
            logger.error(this._getLogCtx(context, { err: apiErr.message, nodeId: node.id, url, method, requestBody: bodyPayload, durationMs }), 'API HTTP node failed or timed out');
        }

        const port = matched ? 'match' : 'noMatch';
        let nextId = this._followEdge(node.id, port);
        if (!nextId) nextId = this._followEdge(node.id, 'out');
        if (nextId) return await this._resolvePassthrough(nextId, context, 0);

        return { xml: XmlBuilder.rel(context.transId, context.callId), nextNodeId: null };
    }

    /**
     * choice — Passthrough. Evaluate variable conditions, route match/noMatch.
     */
    async _handleChoice(node, input, context) {
        const cfg = node.config;
        const variables = context.variables || {};

        const actualValue = this._replace(cfg.variable, context);
        let matched = this._evalCondition(cfg.condition, actualValue, cfg.value);

        // Additional conditions (AND/OR chains)
        if (matched && cfg.additionalConditions) {
            for (const cond of cfg.additionalConditions) {
                const condActual = this._replace(cond.variable, context);
                const condResult = this._evalCondition(cond.condition, condActual, cond.value);

                if (cond.operator === 'AND') {
                    matched = matched && condResult;
                } else if (cond.operator === 'OR') {
                    matched = matched || condResult;
                }
            }
        }

        const port = matched ? 'match' : 'noMatch';
        const nextId = this._followEdge(node.id, port);
        if (nextId) return await this._resolvePassthrough(nextId, context, 0);

        return { xml: XmlBuilder.rel(context.transId, context.callId), nextNodeId: null };
    }

    /**
     * repeat — Play entry message, decrement counter.
     *          If retries exhausted, play exit message and follow `out`.
     */
    async _handleRepeat(node, input, context) {
        const cfg = node.config || {};
        const maxReps = cfg.numberOfRepetitions || 1;

        context.variables = context.variables || {};
        const repeatKey = `_repeat_${node.id}`;
        const exitPlayedKey = `_repeat_exit_${node.id}`;
        const currentCount = parseInt(context.variables[repeatKey] || '0', 10);
        const exitPlayed = context.variables[exitPlayedKey] === '1';

        // 1. Exit message finished playing -> follow out edge / release
        if (exitPlayed) {
            const nextId = this._followEdge(node.id, 'out');
            if (nextId) return await this._resolvePassthrough(nextId, context, 0);
            return { xml: XmlBuilder.rel(context ? context.transId : null, context ? context.callId : null), nextNodeId: null };
        }

        // 2. Check key match first if user pressed a key!
        const inputStr = input !== null && input !== undefined ? String(input) : '';
        if (inputStr !== '' && cfg.keysToMatch && cfg.keysToMatch.includes(inputStr)) {
            const matchNodeId = this._followEdge(node.id, 'match', inputStr);
            if (matchNodeId) {
                return await this._resolvePassthrough(matchNodeId, context, 0);
            }
        }

        // 3. Check if repetition limit (maxReps) has been reached!
        if (currentCount >= maxReps) {
            logger.info(this._getLogCtx(context, { repeatNodeId: node.id, currentCount, maxReps }), 'Repeat repetitions exhausted; following exit/out path');

            // Repetitions EXHAUSTED -> play exitMessage if valid content is available
            const exitMsg = cfg.exitMessage;
            const hasExitMsg = exitMsg && (
                (Array.isArray(exitMsg.messageItems) && exitMsg.messageItems.some(item =>
                    (item.ttsText && String(item.ttsText).trim()) ||
                    item.selectedAudioPath || item.uploadFileUrl || item.selectedAudioUrl || item.selectedAudioName
                )) ||
                (exitMsg.ttsText && String(exitMsg.ttsText).trim()) ||
                exitMsg.selectedAudioPath || exitMsg.selectedAudioUrl || exitMsg.uploadFileUrl
            );

            if (hasExitMsg) {
                context.variables[exitPlayedKey] = '1';
                const resolvedNode = this._resolveNodeConfig(node, context);
                await this._generateTtsAudioFlow(resolvedNode);
                const xml = XmlBuilder.buildMessageXml(context.transId, context.callId, resolvedNode.config.exitMessage);
                return { xml, nextNodeId: node.id };
            }

            // If no exit message, follow out edge (or fallback to noMatch / noResponse)
            let nextId = this._followEdge(node.id, 'out');
            if (!nextId) nextId = this._followEdge(node.id, inputStr !== '' ? 'noMatch' : 'noResponse');
            if (!nextId) nextId = this._followEdge(node.id, 'noMatch');
            if (!nextId) nextId = this._followEdge(node.id, 'noResponse');
            if (nextId) return await this._resolvePassthrough(nextId, context, 0);
            return { xml: XmlBuilder.rel(context ? context.transId : null, context ? context.callId : null), nextNodeId: null };
        }

        // 4. Increment count for this repetition attempt
        const newCount = currentCount + 1;
        context.variables[repeatKey] = String(newCount);

        // 5. Check if entryMessage prompt content exists
        const msgObj = cfg.entryMessage || cfg;
        const items = Array.isArray(msgObj.messageItems) ? msgObj.messageItems : (Array.isArray(cfg.messageItems) ? cfg.messageItems : []);
        const hasItemsContent = items.some(item =>
            (item.ttsText && String(item.ttsText).trim()) ||
            item.selectedAudioPath || item.uploadFileUrl || item.selectedAudioUrl || item.selectedAudioName
        );
        const hasTtsContent = Boolean((msgObj.ttsText && String(msgObj.ttsText).trim()) || (cfg.ttsText && String(cfg.ttsText).trim()));
        const hasAudioContent = Boolean(msgObj.selectedAudioPath || msgObj.selectedAudioUrl || msgObj.uploadFileUrl || cfg.selectedAudioPath || cfg.selectedAudioUrl || cfg.uploadFileUrl);
        const hasEntryMsgContent = hasItemsContent || hasTtsContent || hasAudioContent;

        if (hasEntryMsgContent) {
            // Play entry message prompt XML
            const resolvedNode = this._resolveNodeConfig(node, context);
            await this._generateTtsAudioFlow(resolvedNode);
            const xml = XmlBuilder.fromGraphNode(context.transId, context.callId, resolvedNode, context);
            return { xml, nextNodeId: node.id };
        }

        // 6. No entry prompt -> follow match / out edge as defined in flow diagram
        let nextId = this._followEdge(node.id, 'match');
        if (!nextId) nextId = this._followEdge(node.id, 'out');
        if (nextId) return await this._resolvePassthrough(nextId, context, 0);

        return { xml: XmlBuilder.rel(context ? context.transId : null, context ? context.callId : null), nextNodeId: null };
    }

    /**
     * jump — Passthrough. Jump to targetWidgetId or follow `out` edge.
     */
    async _handleJump(node, input, context) {
        const cfg = node.config;

        // If jumping within the current flow, resolve the target widget directly
        if (cfg.jumpTo === 'current_flow' && cfg.targetWidgetId) {
            // Reset repeat variables when jumping back to a menu widget
            for (const key of Object.keys(context.variables || {})) {
                if (key.startsWith('_repeat_')) {
                    delete context.variables[key];
                }
            }
            return await this._resolvePassthrough(cfg.targetWidgetId, context, 0);
        }

        // Otherwise follow out edge
        const nextId = this._followEdge(node.id, 'out');
        if (nextId) return await this._resolvePassthrough(nextId, context, 0);

        return { xml: XmlBuilder.rel(context.transId, context.callId), nextNodeId: null };
    }

    /**
     * voicemail — Generate record action XML. On record_done, follow `out`.
     */
    async _handleVoicemail(node, input, context) {
        if (input !== null && input !== undefined) {
            const nextId = this._followEdge(node.id, 'out');
            if (nextId) return await this._resolvePassthrough(nextId, context, 0);
            return { xml: XmlBuilder.rel(context.transId, context.callId), nextNodeId: null };
        }
        const resolvedNode = this._resolveNodeConfig(node, context);
        await this._generateTtsAudioFlow(resolvedNode);
        const xml = XmlBuilder.fromGraphNode(context.transId, context.callId, resolvedNode, context);
        return { xml, nextNodeId: node.id };
    }

    /**
     * sms — Passthrough side-effect. Fire SMS API asynchronously, follow `out`.
     * Supports senderId DB lookup (`sender_id` table), variableMappings (query & body params),
     * and dynamic recipient resolution.
     */
    async _handleSms(node, input, context) {
        const cfg = node.config || {};
        const senderIdId = cfg.senderId || cfg.sender_id || (Array.isArray(cfg.senderIds) && cfg.senderIds[0]);

        // Resolve sender_id from DB table sender_id if populated
        let resolvedSenderName = null;
        if (senderIdId) {
            resolvedSenderName = await this._resolveSenderId(senderIdId);
            logger.info({ nodeId: node.id, senderIdId, resolvedSenderName }, 'Resolved SMS sender_id from DB');
        }

        // Determine target recipient numbers
        const recipients = [];
        const callerNum = context.callerId || context.from || getVarWithFallback(context.variables, 'caller_id') || getVarWithFallback(context.variables, 'source');
        const calleeNum = context.dest || context.to || getVarWithFallback(context.variables, 'dest');

        if (cfg.sendToCaller && callerNum) recipients.push(callerNum);
        if (cfg.sendToCallee && calleeNum) recipients.push(calleeNum);
        if (cfg.additionalNumbers) {
            const addNums = String(cfg.additionalNumbers).split(',').map(n => n.trim()).filter(Boolean);
            recipients.push(...addNums);
        }

        const rawUrl = cfg.url || cfg.apiUrl || '';
        const method = (cfg.method || cfg.requestType || 'POST').toUpperCase();
        const { queryParams, bodyParams, headerParams } = this._applyVariableMappings(cfg, context);

        if (rawUrl) {
            let targetUrl = this._interpolateVariables(rawUrl, context);

            // Append query params to URL if mapped to query/url
            if (Object.keys(queryParams).length > 0) {
                try {
                    const urlObj = new URL(targetUrl.includes('://') ? targetUrl : `http://${targetUrl}`);
                    for (const [qKey, qVal] of Object.entries(queryParams)) {
                        urlObj.searchParams.append(qKey, qVal);
                    }
                    targetUrl = urlObj.toString();
                } catch (e) {
                    logger.warn({ err: e, targetUrl }, 'Failed to format SMS query URL');
                }
            }

            const headers = {};
            if (Array.isArray(cfg.headers)) {
                for (const h of cfg.headers) {
                    if (h && h.key) headers[h.key] = this._interpolateVariables(h.value || '', context);
                }
            }
            for (const [hKey, hVal] of Object.entries(headerParams)) {
                headers[hKey] = hVal;
            }

            let bodyPayload = undefined;
            if (method !== 'GET' && method !== 'HEAD') {
                if (cfg.body) {
                    let replacedBody = this._interpolateVariables(cfg.body, context);
                    try {
                        const parsedObj = JSON.parse(replacedBody);
                        if (resolvedSenderName) parsedObj.from = resolvedSenderName;
                        if (Object.keys(bodyParams).length > 0) Object.assign(parsedObj, bodyParams);

                        // Inject resolved recipient if shortMessages format
                        if (Array.isArray(parsedObj.shortMessages) && recipients.length > 0) {
                            parsedObj.shortMessages.forEach((msg, idx) => {
                                if (recipients[idx]) msg.recipient = recipients[idx];
                            });
                        }
                        bodyPayload = JSON.stringify(parsedObj);
                    } catch (e) {
                        bodyPayload = replacedBody;
                    }
                } else if (Object.keys(bodyParams).length > 0 || resolvedSenderName || recipients.length > 0) {
                    const bodyObj = { ...bodyParams };
                    if (resolvedSenderName) bodyObj.from = resolvedSenderName;
                    if (recipients.length > 0) bodyObj.to = recipients.length === 1 ? recipients[0] : recipients;
                    bodyPayload = JSON.stringify(bodyObj);
                }

                if (bodyPayload !== undefined && !headers['Content-Type'] && !headers['content-type']) {
                    headers['Content-Type'] = 'application/json';
                }
            }

            // Asynchronously dispatch SMS HTTP request
            (async () => {
                try {
                    logger.info(this._getLogCtx(context, {
                        nodeId: node.id,
                        url: targetUrl,
                        method,
                        headers,
                        sender: resolvedSenderName,
                        recipients,
                        requestBody: bodyPayload
                    }), 'Dispatching SMS HTTP Request...');
                    const res = await (globalThis.fetch ? globalThis.fetch(targetUrl, { method, headers, body: bodyPayload }) : Promise.reject(new Error('fetch not available')));
                    const resText = await res.text().catch(() => '');
                    logger.info(this._getLogCtx(context, {
                        nodeId: node.id,
                        url: targetUrl,
                        status: res.status,
                        response: resText.substring(0, 1000)
                    }), 'SMS HTTP Request completed');
                } catch (err) {
                    logger.error(this._getLogCtx(context, {
                        err: err.message,
                        nodeId: node.id,
                        url: targetUrl,
                        method,
                        requestBody: bodyPayload
                    }), 'Failed to dispatch SMS HTTP Request');
                }
            })();
        } else {
            logger.info(this._getLogCtx(context, {
                nodeId: node.id,
                sender: resolvedSenderName,
                recipients,
                bodyParams
            }), 'SMS node executed (logged without remote endpoint)');
        }

        const nextId = this._followEdge(node.id, 'out');
        if (nextId) return await this._resolvePassthrough(nextId, context, 0);
        return { xml: XmlBuilder.rel(context.transId, context.callId), nextNodeId: null };
    }

    _interpolateVariables(str, context) {
        if (!str || typeof str !== 'string') return str;
        return str.replace(/\{\{([^}]+)\}\}/g, (match, key) => {
            const val = getVarWithFallback(context.variables, key.trim());
            return val !== undefined ? val : match;
        });
    }

    /**
     * email — Passthrough side-effect. Dispatch Email request, follow `out`.
     */
    async _handleEmail(node, input, context) {
        const cfg = node.config || {};
        const recipients = [];
        if (cfg.recipients) recipients.push(...String(this._replace(cfg.recipients, context)).split(',').map(r => r.trim()).filter(Boolean));
        
        const callerEmail = getVarWithFallback(context.variables, 'caller_email') || getVarWithFallback(context.variables, 'email');
        if (cfg.sendToCaller && callerEmail) recipients.push(callerEmail);

        const subject = this._replace(cfg.subject || 'IVR Notification', context);
        const body = this._replace(cfg.body || '', context);

        logger.info(this._getLogCtx(context, { nodeId: node.id, recipients, subject, requestBody: JSON.stringify({ recipients, subject, body }) }), 'Email node triggered');

        const rawUrl = cfg.url || cfg.apiUrl || process.env.EMAIL_API_URL || '';
        if (rawUrl) {
            (async () => {
                try {
                    const method = (cfg.method || 'POST').toUpperCase();
                    const headers = { 'Content-Type': 'application/json' };
                    const payload = JSON.stringify({ recipients, subject, body });
                    logger.info(this._getLogCtx(context, { nodeId: node.id, url: rawUrl, method, headers, requestBody: payload }), 'Dispatching Email HTTP Request...');
                    const res = await (globalThis.fetch ? globalThis.fetch(rawUrl, { method, headers, body: payload }) : Promise.reject(new Error('fetch not available')));
                    const resText = await res.text().catch(() => '');
                    logger.info(this._getLogCtx(context, { nodeId: node.id, url: rawUrl, status: res.status, response: resText.substring(0, 1000) }), 'Email HTTP dispatch completed');
                } catch (err) {
                    logger.error(this._getLogCtx(context, { err: err.message, nodeId: node.id, url: rawUrl }), 'Failed to dispatch Email HTTP Request');
                }
            })();
        }

        const nextId = this._followEdge(node.id, 'out');
        if (nextId) return await this._resolvePassthrough(nextId, context, 0);
        return { xml: XmlBuilder.rel(context.transId, context.callId), nextNodeId: null };
    }

    /**
     * date_time — Passthrough. Evaluate current time against working hours.
     */
    async _handleDateTime(node, input, context) {
        const cfg = node.config;
        let matched = false;

        const timeToMinutes = (str) => {
            if (!str) return 0;
            const cleanStr = str.replace(/[^\d:]/g, '');
            const parts = cleanStr.split(':');
            const hours = parseInt(parts[0], 10) || 0;
            const minutes = parseInt(parts[1], 10) || 0;
            return hours * 60 + minutes;
        };

        try {
            const tz = cfg.timezone || 'Asia/Kolkata';
            const now = new Date();
            
            // Format date and time in the configured timezone
            const dtfDate = new Intl.DateTimeFormat('en-US', {
                timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit'
            });
            const dtfTime = new Intl.DateTimeFormat('en-US', {
                timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false
            });
            const dtfWeekday = new Intl.DateTimeFormat('en-US', {
                timeZone: tz, weekday: 'short'
            });

            const parts = dtfDate.formatToParts(now);
            const year = parseInt(parts.find(p => p.type === 'year').value, 10);
            const month = parseInt(parts.find(p => p.type === 'month').value, 10);
            const day = parseInt(parts.find(p => p.type === 'day').value, 10);
            const yyyymmdd = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`; // e.g. "2026-07-18"

            const timeParts = dtfTime.formatToParts(now);
            const hourPart = timeParts.find(p => p.type === 'hour').value;
            const minutePart = timeParts.find(p => p.type === 'minute').value;
            
            const cleanHour = hourPart.replace(/\D/g, '');
            const cleanMinute = minutePart.replace(/\D/g, '');
            
            let hoursVal = parseInt(cleanHour, 10) || 0;
            if (hoursVal === 24) {
                hoursVal = 0;
            }
            const cleanHourStandard = String(hoursVal).padStart(2, '0');
            const timeStr = `${cleanHourStandard}:${cleanMinute.padStart(2, '0')}`;

            // Construct UTC date object matching the target date components
            // to extract day of week in a locale-independent and ICU-independent way
            const utcDate = new Date(Date.UTC(year, month - 1, day));
            const dayOfWeek = utcDate.getUTCDay();

            const dayOfWeek1to7 = dayOfWeek === 0 ? 7 : dayOfWeek;

            if (cfg.branchType === 'working_hours') {
                const days = Array.isArray(cfg.daysOfWeek) ? cfg.daysOfWeek.map(Number) : [];
                if (dayOfWeek !== -1 && (days.includes(dayOfWeek) || days.includes(dayOfWeek1to7))) {
                    const timeWindows = Array.isArray(cfg.timeWindows) ? cfg.timeWindows : [];
                    const nowMinutes = timeToMinutes(timeStr);
                    for (const window of timeWindows) {
                        if (window.from && window.to) {
                            const fromMin = timeToMinutes(window.from);
                            let toMin = timeToMinutes(window.to);
                            if (window.to === '00:00' || toMin === 0) {
                                toMin = 24 * 60; // 1440 minutes
                            }
                            if (toMin < fromMin) {
                                // Cross-midnight window
                                if (nowMinutes >= fromMin || nowMinutes <= toMin) {
                                    matched = true;
                                    break;
                                }
                            } else {
                                if (nowMinutes >= fromMin && nowMinutes <= toMin) {
                                    matched = true;
                                    break;
                                }
                            }
                        }
                    }
                }
            } else if (cfg.branchType === 'holiday' || cfg.branchType === 'holidays') {
                if (cfg.holidayDate) {
                    const formattedHoliday = cfg.holidayDate.replace(/\//g, '-');
                    const formattedToday = `${month}-${day}-${year}`;
                    matched = (yyyymmdd === cfg.holidayDate || yyyymmdd === formattedHoliday || formattedToday === cfg.holidayDate);
                }
            } else if (cfg.branchType === 'date_range') {
                if (cfg.dateFrom && cfg.dateTo) {
                    matched = (yyyymmdd >= cfg.dateFrom && yyyymmdd <= cfg.dateTo);
                }
            } else {
                // Fallback to simple 9 AM - 6 PM check if branchType is unrecognized
                const nowMinutes = timeToMinutes(timeStr);
                matched = nowMinutes >= 9 * 60 && nowMinutes < 18 * 60;
            }
        } catch (e) {
            logger.error({ err: e }, 'DateTime evaluation failed');
            matched = false;
        }

        const port = matched ? 'match' : 'noMatch';
        const nextId = this._followEdge(node.id, port);
        if (nextId) return await this._resolvePassthrough(nextId, context, 0);

        return { xml: XmlBuilder.rel(context.transId, context.callId), nextNodeId: null };
    }

    // ──────────────────────────────────────────────
    //  Utilities
    // ──────────────────────────────────────────────

    _evalCondition(condition, actual, expected) {
        const a = String(actual || '');
        const e = String(expected || '');
        switch (condition) {
            case 'equals': return a === e;
            case 'not_equals': return a !== e;
            case 'contains': return a.includes(e);
            case 'gt': return parseFloat(a) > parseFloat(e);
            case 'gte': return parseFloat(a) >= parseFloat(e);
            case 'lt': return parseFloat(a) < parseFloat(e);
            case 'lte': return parseFloat(a) <= parseFloat(e);
            default: return a === e;
        }
    }



    _replace(str, context) {
        if (!str) return '';
        return str.replace(/\{\{(\w+)\}\}/g, (_, key) => {
            const valFromCtx = getVarWithFallback(context, key);
            if (valFromCtx !== undefined && valFromCtx !== null) return String(valFromCtx);
            if (context.variables) {
                const valFromVars = getVarWithFallback(context.variables, key);
                if (valFromVars !== undefined && valFromVars !== null) return String(valFromVars);
            }
            return '';
        });
    }

    /**
     * Deep-clone a node and resolve all {{variable}} placeholders in its config strings.
     * Used before passing to XmlBuilder so TTS text, file paths, etc. get substituted.
     */
    _resolveNodeConfig(node, context) {
        const resolved = JSON.parse(JSON.stringify(node)); // Deep clone
        this._deepReplace(resolved.config, context);
        return resolved;
    }

    _deepReplace(obj, context) {
        if (!obj || typeof obj !== 'object') return;
        for (const key of Object.keys(obj)) {
            if (typeof obj[key] === 'string') {
                obj[key] = this._replace(obj[key], context);
            } else if (Array.isArray(obj[key])) {
                for (let i = 0; i < obj[key].length; i++) {
                    if (typeof obj[key][i] === 'string') {
                        obj[key][i] = this._replace(obj[key][i], context);
                    } else if (typeof obj[key][i] === 'object') {
                        this._deepReplace(obj[key][i], context);
                    }
                }
            } else if (typeof obj[key] === 'object') {
                this._deepReplace(obj[key], context);
            }
        }
    }

    /**
     * Finds TTS configurations in a resolved node and converts them into physical audio 
     * files to be served directly, dynamically altering the config so `XmlBuilder`
     * uses the cached file path instead of requesting real-time TTS from the gateway.
     */
    async _generateTtsAudioFlow(node) {
        if (!node || !node.config) return;

        try {
            switch (node.type) {
                case 'ivr_menu': {
                    if (Array.isArray(node.config.messageItems)) {
                        for (const msgItem of node.config.messageItems) {
                            if (msgItem.type === 'tts' && msgItem.ttsText) {
                                const isDirectFile = /^(?:https?:\/\/|\/|\.\/|\.\.\/).+\.(?:wav|mp3|gsm)$/i.test(msgItem.ttsText) || msgItem.ttsText.startsWith('/');
                                if (isDirectFile) {
                                    msgItem.type = 'file';
                                    msgItem.selectedAudioSource = 'offline';
                                    msgItem.uploadFileUrl = msgItem.ttsText;
                                } else {
                                    const varType = msgItem.variableType || msgItem.variable_type || 'text';
                                    const filePath = await TTSService.getAudioFile(msgItem.ttsText, msgItem.language, varType, msgItem.speechRate);
                                    if (filePath) {
                                        msgItem.type = 'file';
                                        msgItem.selectedAudioSource = 'offline';
                                        msgItem.uploadFileUrl = filePath;
                                    }
                                }
                            }
                        }
                    }
                    break;
                }
                case 'play':
                case 'keypress':
                case 'speech': {
                    if (Array.isArray(node.config.messageItems)) {
                        for (const msgItem of node.config.messageItems) {
                            if (msgItem.type === 'tts' && msgItem.ttsText) {
                                const isDirectFile = /^(?:https?:\/\/|\/|\.\/|\.\.\/).+\.(?:wav|mp3|gsm)$/i.test(msgItem.ttsText) || msgItem.ttsText.startsWith('/');
                                if (isDirectFile) {
                                    msgItem.type = 'file';
                                    msgItem.selectedAudioSource = 'offline';
                                    msgItem.uploadFileUrl = msgItem.ttsText;
                                } else {
                                    const varType = msgItem.variableType || msgItem.variable_type || 'text';
                                    const filePath = await TTSService.getAudioFile(msgItem.ttsText, msgItem.language, varType, msgItem.speechRate);
                                    if (filePath) {
                                        msgItem.type = 'file';
                                        msgItem.selectedAudioSource = 'offline';
                                        msgItem.uploadFileUrl = filePath;
                                    }
                                }
                            }
                        }
                    }
                    if (node.config.messageSource === 'tts' && node.config.ttsText) {
                        const varType = node.config.variableType || node.config.variable_type || 'text';
                        const filePath = await TTSService.getAudioFile(node.config.ttsText, node.config.language, varType, node.config.speechRate);
                        if (filePath) {
                            node.config.messageSource = 'audio';
                            node.config.selectedAudioSource = 'offline';
                            node.config.uploadFileUrl = filePath;
                        }
                    }
                    break;
                }
                case 'repeat': {
                    const processMsg = async (msg) => {
                        if (!msg) return;
                        if (Array.isArray(msg.messageItems)) {
                            for (const msgItem of msg.messageItems) {
                                if (msgItem.type === 'tts' && msgItem.ttsText) {
                                    const isDirectFile = /^(?:https?:\/\/|\/|\.\/|\.\.\/).+\.(?:wav|mp3|gsm)$/i.test(msgItem.ttsText) || msgItem.ttsText.startsWith('/');
                                    if (isDirectFile) {
                                        msgItem.type = 'file';
                                        msgItem.selectedAudioSource = 'offline';
                                        msgItem.uploadFileUrl = msgItem.ttsText;
                                    } else {
                                        const varType = msgItem.variableType || msgItem.variable_type || 'text';
                                        const filePath = await TTSService.getAudioFile(msgItem.ttsText, msgItem.language, varType, msgItem.speechRate);
                                        if (filePath) {
                                            msgItem.type = 'file';
                                            msgItem.selectedAudioSource = 'offline';
                                            msgItem.uploadFileUrl = filePath;
                                        }
                                    }
                                }
                            }
                        } else if (msg.messageSource === 'tts' && msg.ttsText) {
                            const varType = msg.variableType || msg.variable_type || 'text';
                            const filePath = await TTSService.getAudioFile(msg.ttsText, msg.language, varType, msg.speechRate);
                            if (filePath) {
                                msg.messageSource = 'audio';
                                msg.selectedAudioSource = 'offline';
                                msg.uploadFileUrl = filePath;
                            }
                        }
                    };
                    await processMsg(node.config.entryMessage);
                    await processMsg(node.config.exitMessage);
                    break;
                }
            }
        } catch (err) {
            logger.error({ err, nodeId: node.id }, 'Error dynamically generating TTS file for flow node');
        }
    }
}

module.exports = FlowEngine;

