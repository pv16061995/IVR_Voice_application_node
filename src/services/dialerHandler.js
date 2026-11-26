const { parseStringPromise } = require('xml2js');
const BillingService = require('./billing');
const FlowEngine = require('./flow');
const XmlBuilder = require('./xmlbuilder');
const pool = require('../config/db');
const { redisCalls, redisFlow, redisActiveCalls, walletGetBalance } = require('../config/redis');
const { checkDialPushIdempotent, recordDialSent, clearDialLegIfMatches, safeClearDialLeg } = require('../lib/idempotency');
const DS = require('../constants/dialingStatus');
const logger = require('pino')();

const REDIS_FLOW_TTL_SEC = parseInt(process.env.REDIS_FLOW_TTL_SEC || '300', 10);

const inactivityTimers = new Map();

function clearInactivityTimer(transId) {
    if (!transId || transId === '0') return;
    const timer = inactivityTimers.get(transId);
    if (timer) {
        clearTimeout(timer);
        inactivityTimers.delete(transId);
        logger.info({ transId }, 'Cleared 30s inactivity timer');
    }
}

function resetInactivityTimer(transId, initialCallId) {
    if (!transId || transId === '0') return;
    clearInactivityTimer(transId);

    logger.info({ transId, callId: initialCallId }, 'Setting 30s inactivity timer');
    const timer = setTimeout(async () => {
        inactivityTimers.delete(transId);
        
        let callId = initialCallId || '';
        try {
            const state = await redisCalls.hgetall(transId);
            if (state && state.callId) {
                callId = state.callId;
            }
        } catch (e) {}

        logger.warn({ transId, callId }, 'Inactivity timeout (30 seconds) triggered — forcing call release');
        
        const relXml = XmlBuilder.rel(transId, callId);
        try {
            const dialerClient = require('./dialerClient');
            if (dialerClient.isConnected) {
                dialerClient.send(relXml);
            }
        } catch (e) {
            logger.error({ err: e, transId }, 'Failed to send inactivity force-hangup');
        }

        const dummyRelEvent = {
            trans_id: transId,
            call_id: callId,
            action: 'rel',
            reason: 'Inactivity Timeout',
            party: 'server',
            cause: '102'
        };
        try {
            await DialerHandler.handleHangup(dummyRelEvent);
        } catch (hErr) {
            logger.error({ err: hErr, transId }, 'Error running handleHangup for inactivity timeout');
        }
    }, 30000);

    inactivityTimers.set(transId, timer);
}

function triggerCallRecording(transId, callId) {
    if (!transId || transId === '0' || !callId) return;
    try {
        const dialerClient = require('./dialerClient');
        if (dialerClient.isConnected) {
            const recordFile = `/home/test_nfs/recordings/${transId}.wav`;
            const recordXml = XmlBuilder.record(transId, callId, recordFile);
            dialerClient.send(recordXml);
            logger.info({ transId, callId, recordFile }, 'Automatically triggered call recording');
        }
    } catch (err) {
        logger.error({ err, transId, callId }, 'Failed to trigger automatic call recording');
    }
}

class DialerHandler {
    static async handleEvent(xmlString) {
        let event;
        try {
            const result = await parseStringPromise(xmlString, { explicitArray: false, mergeAttrs: true });
            event = result.app_data || {};
            logger.info({ action: event.action || event['@action'] }, 'Received XML Event');
        } catch (err) {
            logger.error({ err }, 'XML Parse Error');
            return XmlBuilder.error('0', 'Invalid XML');
        }

        const action = event.action;
        const transId = event.trans_id || '0';

        if (transId && transId !== '0') {
            clearInactivityTimer(transId);
            const incomingPlaybackId = event.playback_id || event.playpack_id || event.media_id || event.prompt_id;
            if (incomingPlaybackId) {
                await redisCalls.hset(transId, 'playback_id', incomingPlaybackId);
                logger.info({ transId, playbackId: incomingPlaybackId }, 'Captured inbound playback_id from gateway event');
            }
        }

        let responseXml = null;
        try {
            switch (action) {
                case 'dial':
                    responseXml = await this.handleDial(event);
                    break;

                case 'register':
                case 'register_done':
                case 'accepted':
                case 'played':
                case 'recognised':
                case 'redirected':
                case 'patched':
                case 'unpatched':
                case 'transffered':
                case 'confcreated':
                case 'confjoined':
                case 'confleft':
                case 'confdeleted':
                case 'partymuted':
                case 'partyunmuted':
                    responseXml = null;
                    break;

                case 'answered':
                    responseXml = await this.handleAnswered(event);
                    break;

                case 'ringing':
                    await this.handleRinging(event);
                    responseXml = null;
                    break;

                case 'dialled':
                    responseXml = await this.handleDialled(event);
                    break;
                case 'answer':
                    responseXml = await this.handleAnswer(event);
                    break;
                case 'incall':
                    responseXml = await this.handleIncoming(event);
                    break;
                case 'playdone':
                    responseXml = await this.handleInput(event);
                    break;
                case 'record_done':
                    responseXml = await this.handleRecordDone(event);
                    break;
                case 'recorded':
                    responseXml = await this.handleRecorded(event);
                    break;
                case 'recognise_done':
                    responseXml = await this.handleRecogniseDone(event);
                    break;

                case 'rel':
                case 'rel_done':
                    responseXml = await this.handleHangup(event);
                    break;
                case 'error':
                    {
                        const wasTerminated = await redisCalls.exists(`vc:hangup_done:${transId}`);
                        if (wasTerminated || (event.reason && event.reason.includes("No Active call"))) {
                            logger.info({ transId }, 'Ignoring gateway error on already-released call');
                            responseXml = null;
                            break;
                        }
                        const relOtherLeg = await this.handleHangup(event);
                        if (relOtherLeg) {
                            responseXml = relOtherLeg;
                            break;
                        }
                        responseXml = XmlBuilder.rel(transId, event.call_id || '');
                        break;
                    }

                default:
                    logger.warn({ action }, 'Unhandled Action');
                    responseXml = null;
                    break;
            }

            if (responseXml && transId && transId !== '0') {
                if (responseXml.includes('action="play"') ||
                    responseXml.includes('action="record"') ||
                    responseXml.includes('action="recognise"') ||
                    responseXml.includes('action="dial"')) {
                    resetInactivityTimer(transId, event.call_id);
                }
            }

            return responseXml;
        } catch (err) {
            logger.error({ err, action }, 'Handler Error');
            return XmlBuilder.error(transId, 'Server Error');
        }
    }

    static async handleDial(event) {
        const transId = event.trans_id;

        if (process.env.ENABLE_GATEWAY_DIAL_DEQUEUE !== '1') {
            logger.warn({ transId }, 'Gateway dial dequeue ignored (set ENABLE_GATEWAY_DIAL_DEQUEUE=1 to enable)');
            return XmlBuilder.error(transId, 'Gateway dial dequeue disabled');
        }

        const connection = await pool.getConnection();

        let record;
        try {
            await connection.beginTransaction();
            const [rows] = await connection.query(
                'SELECT * FROM Dialing WHERE Status = ? LIMIT 1 FOR UPDATE SKIP LOCKED',
                [DS.PENDING]
            );

            if (rows.length === 0) {
                await connection.rollback();
                return XmlBuilder.error(transId, 'No records');
            }

            record = rows[0];
            const [upd] = await connection.query(
                'UPDATE Dialing SET Status = ?, starttime = NOW() WHERE id = ? AND Status = ?',
                [DS.IN_FLIGHT, record.id, DS.PENDING]
            );
            if (!upd || upd.affectedRows !== 1) {
                await connection.rollback();
                return XmlBuilder.error(transId, 'No records');
            }

            await connection.commit();
        } catch (err) {
            try {
                await connection.rollback();
            } catch (rbErr) {
                logger.error({ err: rbErr }, 'Rollback after handleDial error');
            }
            throw err;
        } finally {
            connection.release();
        }

        const cli = record.CLI;
        const formattedSource = cli;
        const sanitizedBparty = XmlBuilder.sanitizePhoneNumber(record.bparty);
        const dest = `sip:${sanitizedBparty}@${process.env.SIP_GW || '1.1.1.1'}`;
        const campaignId = record.CampaignId;

        const idem0 = await checkDialPushIdempotent(redisCalls, record.id, transId);
        if (idem0.action === 'skip_sent') {
            return XmlBuilder.dial(transId, formattedSource, dest);
        }
        if (idem0.action === 'conflict') {
            logger.warn(
                { recordId: record.id, transId, priorTransId: idem0.priorTransId },
                'Gateway handleDial idempotency conflict'
            );
            await pool.query(
                'UPDATE Dialing SET Status = ?, starttime = NULL WHERE id = ? AND Status = ?',
                [DS.PENDING, record.id, DS.IN_FLIGHT]
            );
            return XmlBuilder.error(transId, 'Dial idempotency conflict');
        }

        let userHash = 'user_default';
        let pulseDuration = 10;
        let ratePerPulse = 0.00;
        let billingType = 'pulse';
        let hasBillingPlan = false;
        try {
            const [campaignInfo] = await pool.query(`
                SELECT c.created_by_user_id as UserHash, vu.pulse_unit_seconds as Pulse_duration, vu.plan_type, vu.rate_per_pulse as Rate_per_pulse
                FROM campaign c
                LEFT JOIN voice_users vu ON vu.user_id = c.created_by_user_id
                WHERE c.id = ? OR c.camp_id = ?
                LIMIT 1
            `, [record.CampaignId, record.CampaignId]);

            if (campaignInfo && campaignInfo.length > 0) {
                if (campaignInfo[0].UserHash != null) {
                    userHash = String(campaignInfo[0].UserHash);
                }
                if (campaignInfo[0].plan_type != null) {
                    billingType = campaignInfo[0].plan_type;
                    pulseDuration = parseInt(campaignInfo[0].Pulse_duration, 10) || 10;
                    ratePerPulse = parseFloat(campaignInfo[0].Rate_per_pulse) || 0.00;
                    hasBillingPlan = true;
                }
            }
        } catch (dbErr) {
            logger.error({ err: dbErr, campaignId: record.CampaignId }, 'Failed to fetch campaign userHash and pulseDuration in handleDial');
        }

        if (!hasBillingPlan) {
            logger.warn({ campaignId: record.CampaignId, recordId: record.id }, 'No billing plan found in handleDial — failing call');
            await pool.query('UPDATE Dialing SET Status = ?, starttime = NOW(), endtime = NOW() WHERE id = ?', [DS.FAILURE, record.id]);
            const now = new Date();
            await pool.query(`
                INSERT INTO VC_CDR (
                    CampaignId, Campaign_name, ChannelId, bparty_num, aparty_num, PlaybackId,
                    Dial_time, Ring_time, Ring_duration, Answer_time, End_time, Call_state,
                    Flow_level, Pulse_duration, Pulse_rate, Call_duration, Termination_cause,
                    Terminating_party, Terminating_reason, Dtmf_list, Direction, Status, Bill, Pulses,
                    UserHash, Account, SIPGW, Channel_type
                ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, 'Idle', 'start', ?, ?, 0, 'No billing plan', 'server', 'No billing plan', '[]', 'Out', 'Failure', 0, 0, ?, ?, ?, 'WEB')
            `, [
                record.CampaignId,
                record.Campaign_name || '',
                transId,
                record.bparty,
                record.CLI,
                '',
                now,
                now,
                10,
                record.Cost || 0,
                userHash,
                record.AccountName || 'default_account',
                process.env.SIP_GW || '127.0.0.1'
            ]);
            return XmlBuilder.error(transId, 'No billing plan');
        }

        const balance = await walletGetBalance(userHash);
        const isPulse = billingType === 'pulse';
        const isLowBalance = isPulse ? (balance < ratePerPulse) : (balance <= 0);

        if (isLowBalance) {
            logger.warn({ campaignId: record.CampaignId, recordId: record.id, balance, ratePerPulse }, 'Insufficient wallet balance in handleDial — failing call');
            await pool.query('UPDATE Dialing SET Status = ?, starttime = NOW(), endtime = NOW() WHERE id = ?', [DS.FAILURE, record.id]);
            const now = new Date();
            await pool.query(`
                INSERT INTO VC_CDR (
                    CampaignId, Campaign_name, ChannelId, bparty_num, aparty_num, PlaybackId,
                    Dial_time, Ring_time, Ring_duration, Answer_time, End_time, Call_state,
                    Flow_level, Pulse_duration, Pulse_rate, Call_duration, Termination_cause,
                    Terminating_party, Terminating_reason, Dtmf_list, Direction, Status, Bill, Pulses,
                    UserHash, Account, SIPGW, Channel_type
                ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, 'Idle', 'start', ?, ?, 0, 'low balance', 'server', 'low balance', '[]', 'Out', 'Failure', 0, 0, ?, ?, ?, 'WEB')
            `, [
                record.CampaignId,
                record.Campaign_name || '',
                transId,
                record.bparty,
                record.CLI,
                '',
                now,
                now,
                record.Pulse || pulseDuration,
                record.Cost || ratePerPulse,
                userHash,
                record.AccountName || 'default_account',
                process.env.SIP_GW || '127.0.0.1'
            ]);
            return XmlBuilder.error(transId, 'low balance');
        }

        try {
            await redisFlow.setex(transId, REDIS_FLOW_TTL_SEC, JSON.stringify({
                campaignId,
                recordId: record.id,
                userHash: userHash,
                cli: cli,
                flowJson: record.FLOW,
                pulseRate: record.Cost,
                pulseDuration: record.Pulse || pulseDuration,
                bparty: record.bparty,
                campaignName: record.Campaign_name,
                accountName: record.AccountName,
                channel: record.Channel || 'WEB',
                dial_time: Date.now()
            }));

            await redisActiveCalls.sadd(campaignId, record.id);
            await recordDialSent(redisCalls, record.id, transId);
            return XmlBuilder.dial(transId, formattedSource, dest);
        } catch (err) {
            logger.error({ err, recordId: record.id }, 'handleDial Redis setup failed — reverting row');
            await redisFlow.del(transId);
            await redisActiveCalls.srem(campaignId, record.id);
            await clearDialLegIfMatches(redisCalls, record.id, transId);
            await pool.query(
                'UPDATE Dialing SET Status = ?, starttime = NULL WHERE id = ? AND Status = ?',
                [DS.PENDING, record.id, DS.IN_FLIGHT]
            );
            return XmlBuilder.error(transId, 'Dial prep failed');
        }
    }

    static async handleAnswer(event) {
        const callId = event.call_id;
        const transId = event.trans_id;

        const state = await redisCalls.hgetall(transId);
        if (state && state.callId && state.callId !== callId) {
            // Check if this callId matches any active patch leg tracking
            let activePatchLegs = [];
            try {
                activePatchLegs = JSON.parse(state.active_patch_legs || '[]');
            } catch (e) {}

            const isMatchedLeg = state.patch_callId === callId || activePatchLegs.includes(callId);

            if (isMatchedLeg) {
                if (state.patched === '1') {
                    logger.info({ transId, callId }, 'Dialed patch leg answer event (duplicate), ignoring/returning null');
                    return null;
                }

                logger.info({ transId, callId }, 'Dialed patch leg answered, sending patch XML and cancelling remaining concurrent legs if any');
                await redisCalls.hmset(transId, {
                    patch_callId: callId,
                    patched: '1'
                });

                // If simultaneous mode, cancel all other active patch legs
                const patchMode = state.patch_mode || 'sequential';
                let responseXml = XmlBuilder.patch(transId, state.callId, callId);

                if (patchMode === 'simultaneous') {
                    const dialerClient = require('./dialerClient');
                    for (const legId of activePatchLegs) {
                        if (legId !== callId) {
                            logger.info({ transId, legId }, 'Cancelling simultaneous losing patch leg');
                            try {
                                if (dialerClient.isConnected) {
                                    dialerClient.send(XmlBuilder.rel(transId, legId));
                                }
                            } catch (err) {
                                logger.error({ err, transId, legId }, 'Failed to cancel losing simultaneous leg');
                            }
                        }
                    }
                }

                return responseXml;
            }

            if (state.flow_state) {
                try {
                    const flowJson = JSON.parse(state.flow_json);
                    const node = flowJson.nodes.find(n => n.id === state.flow_state);
                    if (node && (node.type === 'call_patch' || node.type === 'dial')) {
                        if (state.patched === '1') {
                            logger.info({ transId, callId }, 'Dialed patch leg answer event (duplicate on call_patch/dial node), ignoring/returning null');
                            return null;
                        }
                        logger.info({ transId, callId, originalCallId: state.callId }, 'Dialed patch leg answered on call_patch/dial node, sending patch XML');
                        await redisCalls.hmset(transId, {
                            patch_callId: callId,
                            patched: '1'
                        });
                        return XmlBuilder.patch(transId, state.callId, callId);
                    }
                } catch (e) {
                    logger.error({ err: e, transId }, 'Error parsing flow_json in handleAnswer check');
                }
            }
        }

        let flowJson, userHash, pulseRate, pulseDuration;
        let fileVars = {};
        let campaignId = null;
        let recordId = null;
        let bparty = '', cli = '', campaignName = '', accountName = '', channel = 'WEB', dialTime = '';

        const dialingInfoStr = await redisFlow.get(transId);
        let dialingInfo = null;
        if (dialingInfoStr) {
            dialingInfo = JSON.parse(dialingInfoStr);
            campaignId = dialingInfo.campaignId;
            recordId = dialingInfo.recordId;
            flowJson = typeof dialingInfo.flowJson === 'string' ? JSON.parse(dialingInfo.flowJson) : dialingInfo.flowJson;
            userHash = dialingInfo.userHash;
            pulseRate = dialingInfo.pulseRate;
            pulseDuration = dialingInfo.pulseDuration;
            if (dialingInfo.variables && typeof dialingInfo.variables === 'object') {
                fileVars = dialingInfo.variables;
            }
            bparty = dialingInfo.bparty || '';
            cli = dialingInfo.cli || '';
            campaignName = dialingInfo.campaignName || '';
            accountName = dialingInfo.accountName || '';
            channel = dialingInfo.channel || 'WEB';
            dialTime = dialingInfo.dial_time || '';
        }

        const billingType = (dialingInfo && dialingInfo.billingType) || 'pulse';

        if (!flowJson) {
            logger.warn({ transId }, 'No Flow JSON found for transaction in Redis DB 2');
            return XmlBuilder.rel(transId, 'Unknown Context');
        }

        const claimKey = `vc:answer_claim:${transId}`;
        const claimed = await redisCalls.set(claimKey, String(callId || ''), 'NX', 'EX', 86400);
        if (claimed !== 'OK') {
            const dupXml = await DialerHandler._duplicateAnswerResume(transId, callId);
            if (dupXml !== undefined) return dupXml;
            logger.warn({ transId }, 'Duplicate answer — no call state to resume');
            return XmlBuilder.rel(transId, callId || '');
        }

        const allowed = await BillingService.startBilling(transId, userHash, pulseRate, pulseDuration, async (tid, cid) => {
            await redisCalls.set(`vc:low_balance:${tid}`, '1', 'EX', 3600);
            const relXml = XmlBuilder.rel(tid, cid);
            try {
                const dialerClient = require('./dialerClient');
                if (dialerClient.isConnected) {
                    dialerClient.send(relXml);
                    logger.warn({ transId: tid }, 'Force-hangup sent: insufficient funds (pulse timer)');
                }
            } catch (e) {
                logger.error({ err: e, transId: tid }, 'Failed to send force-hangup from pulse timer');
            }
        }, billingType);
        if (!allowed) {
            await redisCalls.del(claimKey);
            const now = new Date();
            try {
                await pool.query(`
                    INSERT INTO VC_CDR (
                        CampaignId, Campaign_name, ChannelId, bparty_num, aparty_num, PlaybackId,
                        Dial_time, Ring_time, Ring_duration, Answer_time, End_time, Call_state,
                        Flow_level, Pulse_duration, Pulse_rate, Call_duration, Termination_cause,
                        Terminating_party, Terminating_reason, Dtmf_list, Direction, Status, Bill, Pulses,
                        UserHash, Account, SIPGW, Channel_type, billing_type
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, 'Idle', 'start', ?, ?, 0, 'low balance', 'server', 'low balance', '[]', 'Out', 'Failure', 0, 0, ?, ?, ?, ?, ?)
                `, [
                    campaignId,
                    campaignName,
                    transId,
                    bparty,
                    cli,
                    '',
                    now,
                    now,
                    pulseDuration || 10,
                    pulseRate || 0,
                    userHash,
                    accountName,
                    (dialingInfo && dialingInfo.sipGwHost) || process.env.SIP_GW || '127.0.0.1',
                    channel,
                    ['pulse', 'channel', 'flat', 'second'].includes(String(billingType || '').toLowerCase()) ? billingType : 'pulse'
                ]);
            } catch (cdrErr) {
                logger.error({ err: cdrErr }, 'Failed to insert failure CDR in handleAnswer');
            }
            return XmlBuilder.rel(transId, callId || '');
        }

        const sipGwHost = (dialingInfo && dialingInfo.sipGwHost) || process.env.SIP_GW || '127.0.0.1';
        const variables = Object.assign({}, fileVars, { sip_gw_host: sipGwHost });

        await redisCalls.hmset(transId, {
            callId: callId,
            campaignId: campaignId,
            recordId: recordId || '',
            userHash,
            flow_state: 'start',
            flow_started: '0',
            variables: JSON.stringify(variables),
            flow_json: JSON.stringify(flowJson),
            bparty: bparty,
            cli: cli,
            campaignName: campaignName,
            accountName: accountName,
            channel: channel,
            dial_time: String(dialTime),
            billing_type: billingType
        });

        const recordFile = `/home/test_nfs/recordings/${transId}.wav`;
        return XmlBuilder.record(transId, callId, recordFile);
    }

    static async handleInput(event) {
        const transId = event.trans_id;
        const input = event.input || '';

        const state = await redisCalls.hgetall(transId);
        if (!state || !state.userHash) {
            const wasHungup = await redisCalls.exists(`vc:hangup_done:${transId}`);
            if (wasHungup) {
                logger.info({ transId }, 'Call already hung up, skipping fallback release command');
                return null;
            }
            return XmlBuilder.rel(transId, (state && state.callId) || '');
        }

        if (input) {
            let dtmfList = [];
            try {
                dtmfList = JSON.parse(state.dtmf_list || '[]');
            } catch (e) { }
            dtmfList.push(input);
            await redisCalls.hset(transId, 'dtmf_list', JSON.stringify(dtmfList));
            state.dtmf_list = JSON.stringify(dtmfList);
        }

        const flowJson = JSON.parse(state.flow_json);
        const engine = new FlowEngine(flowJson);
        const variables = JSON.parse(state.variables || '{}');
        const context = {
            transId,
            callId: state.callId,
            variables,
            direction: state.direction,
            sipGwHost: state.sipGwHost || variables.sip_gw_host || process.env.SIP_GW,
            sourceHost: state.sourceHost || variables.source_host || '',
            callerId: state.cli || variables.source,
            cli: state.cli || variables.source,
            bparty: state.bparty || variables.dest,
            calledNumber: state.bparty || variables.dest,
            appId: state.direction === 'In' ? (state.app_id || process.env.APP_ID || 'app') : 'app'
        };
        const result = await engine.execute(state.flow_state, input, context);

        if (result.nextNodeId) {
            await redisCalls.hset(transId, 'flow_state', result.nextNodeId);
            await redisCalls.hset(transId, 'variables', JSON.stringify(variables));
        }

        return result.xml;
    }

    static async handleRecordDone(event) {
        const transId = event.trans_id;
        const recordFile = event.record_file || '';

        const state = await redisCalls.hgetall(transId);
        if (state && state.variables) {
            try {
                const variables = JSON.parse(state.variables || '{}');
                if (recordFile) {
                    variables.record_file = recordFile;
                    await redisCalls.hset(transId, 'variables', JSON.stringify(variables));
                }
            } catch (e) {
                logger.error({ err: e, transId }, 'Failed to save record_file variable in handleRecordDone');
            }
        }

        logger.info({ transId, recordFile }, 'Received record_done event, recording file saved');
        return null;
    }

    static async handleRecorded(event) {
        const transId = event.trans_id || '0';
        const callId = event.call_id;

        logger.info({ transId, callId }, 'Received recorded ack from gateway');

        const state = await redisCalls.hgetall(transId);
        if (!state || !state.flow_json) {
            logger.warn({ transId }, 'No flow context found on recorded ack');
            return null;
        }

        if (state.flow_started === '1') {
            logger.info({ transId }, 'Flow already started for this call, ignoring duplicate recorded ack');
            return null;
        }

        await redisCalls.hset(transId, 'flow_started', '1');

        let flowJson, variables;
        try {
            flowJson = JSON.parse(state.flow_json);
            variables = JSON.parse(state.variables || '{}');
        } catch (err) {
            logger.error({ err, transId }, 'Failed to parse flow_json/variables in handleRecorded');
            return XmlBuilder.rel(transId, callId || '');
        }

        const engine = new FlowEngine(flowJson);
        const context = {
            transId,
            callId: state.callId || callId,
            variables,
            direction: state.direction,
            sipGwHost: state.sipGwHost || variables.sip_gw_host || process.env.SIP_GW,
            sourceHost: state.sourceHost || variables.source_host || '',
            callerId: state.cli || variables.source,
            cli: state.cli || variables.source,
            bparty: state.bparty || variables.dest,
            calledNumber: state.bparty || variables.dest,
            appId: state.direction === 'In' ? (state.app_id || process.env.APP_ID || 'app') : 'app'
        };
        const result = await engine.execute(state.flow_state || 'start', null, context);

        if (result.nextNodeId) {
            await redisCalls.hmset(transId, {
                flow_state: result.nextNodeId,
                variables: JSON.stringify(variables)
            });
        }

        return result.xml;
    }

    static async handleRecogniseDone(event) {
        const transId = event.trans_id;
        const input = event.input || '';

        const state = await redisCalls.hgetall(transId);
        if (!state || !state.userHash) {
            const wasHungup = await redisCalls.exists(`vc:hangup_done:${transId}`);
            if (wasHungup) {
                logger.info({ transId }, 'Call already hung up, skipping fallback release command');
                return null;
            }
            return XmlBuilder.rel(transId, (state && state.callId) || '');
        }

        const flowJson = JSON.parse(state.flow_json);
        const engine = new FlowEngine(flowJson);
        const variables = JSON.parse(state.variables || '{}');
        const result = await engine.execute(state.flow_state, input, { transId, callId: state.callId, variables });

        if (result.nextNodeId) {
            await redisCalls.hset(transId, 'flow_state', result.nextNodeId);
            await redisCalls.hset(transId, 'variables', JSON.stringify(variables));
        }

        return result.xml;
    }

    static async _duplicateAnswerResume(transId, callId) {
        for (let i = 0; i < 20; i++) {
            const state = await redisCalls.hgetall(transId);
            if (state && state.flow_json && state.flow_state) {
                const flowJson = JSON.parse(state.flow_json);
                const engine = new FlowEngine(flowJson);
                const variables = JSON.parse(state.variables || '{}');
                const cid = state.callId || callId || '';
                const context = {
                    transId,
                    callId: cid,
                    variables,
                    direction: state.direction,
                    sipGwHost: state.sipGwHost || variables.sip_gw_host || process.env.SIP_GW,
                    sourceHost: state.sourceHost || variables.source_host || '',
                    callerId: state.cli || variables.source,
                    cli: state.cli || variables.source,
                    bparty: state.bparty || variables.dest,
                    calledNumber: state.bparty || variables.dest,
                    appId: state.direction === 'In' ? (state.app_id || process.env.APP_ID || 'app') : 'app'
                };
                const result = await engine.execute(state.flow_state, null, context);
                if (result.nextNodeId) {
                    await redisCalls.hset(transId, 'flow_state', result.nextNodeId);
                    await redisCalls.hset(transId, 'variables', JSON.stringify(variables));
                }
                return result.xml;
            }
            if (state && state.billing_active && !state.flow_json) {
                const flowStr = await redisFlow.get(transId);
                if (flowStr) {
                    try {
                        const dialingInfo = JSON.parse(flowStr);
                        const campaignId = dialingInfo.campaignId;
                        const recordId = dialingInfo.recordId;
                        let flowJson = dialingInfo.flowJson;
                        flowJson = typeof flowJson === 'string' ? JSON.parse(flowJson) : flowJson;
                        const fileVars = dialingInfo.variables && typeof dialingInfo.variables === 'object'
                            ? dialingInfo.variables
                            : {};
                        const variables = Object.assign({}, fileVars);
                        await redisCalls.hmset(transId, {
                            callId: String(callId || ''),
                            campaignId: String(campaignId || ''),
                            recordId: recordId != null ? String(recordId) : '',
                            userHash: state.userHash || dialingInfo.userHash || 'user_default',
                            flow_state: 'start',
                            variables: JSON.stringify(variables),
                            flow_json: JSON.stringify(flowJson),
                            bparty: dialingInfo.bparty || '',
                            cli: dialingInfo.cli || '',
                            campaignName: dialingInfo.campaignName || '',
                            accountName: dialingInfo.accountName || '',
                            channel: dialingInfo.channel || 'WEB',
                            dial_time: String(dialingInfo.dial_time || '')
                        });
                        const engine = new FlowEngine(flowJson);
                        const cid = String(callId || '');
                        const result = await engine.execute('start', null, { transId, callId: cid, variables });
                        if (result.nextNodeId) {
                            await redisCalls.hset(transId, 'flow_state', result.nextNodeId);
                            await redisCalls.hset(transId, 'variables', JSON.stringify(variables));
                        }
                        return result.xml;
                    } catch (e) {
                        logger.error({ err: e, transId }, 'duplicateAnswerResume recovery failed');
                    }
                }
            }
            await new Promise((r) => setTimeout(r, 25));
        }
        return undefined;
    }

    static async handleHangup(event) {
        const transId = event.trans_id;
        const hungupCallId = event.call_id;

        if (transId && transId !== '0') {
            clearInactivityTimer(transId);
        }

        let state = await redisCalls.hgetall(transId);
        if (state && Object.keys(state).length === 0) {
            state = null;
        }

        // --- Sequential Fallback Logic ---
        if (state && state.patch_mode === 'sequential' && state.patched !== '1') {
            let activePatchLegs = [];
            try {
                activePatchLegs = JSON.parse(state.active_patch_legs || '[]');
            } catch (e) {}

            const isCurrentPatchLeg = hungupCallId === state.patch_callId || activePatchLegs.includes(hungupCallId);
            if (isCurrentPatchLeg) {
                let patchNumbers = [];
                try {
                    patchNumbers = JSON.parse(state.patch_numbers || '[]');
                } catch (e) {}

                let patchIndex = parseInt(state.patch_index || '0', 10);
                patchIndex++;

                if (patchIndex < patchNumbers.length) {
                    logger.info({ transId, patchIndex, nextNumber: patchNumbers[patchIndex] }, 'Sequential patch leg failed, trying next patch number');
                    await redisCalls.hset(transId, 'patch_index', String(patchIndex));

                    const stripSip = (val) => {
                        let s = val || '';
                        if (typeof s === 'string') {
                            if (s.toLowerCase().startsWith('sip:')) s = s.substring(4);
                            if (s.includes('@')) s = s.split('@')[0];
                            s = s.trim();
                        }
                        return s;
                    };

                    const source = stripSip(state.cliId || '');
                    const destHost = state.sourceHost || state.sipGwHost || process.env.SIP_GW || '127.0.0.1';
                    const nextDest = `sip:${stripSip(patchNumbers[patchIndex])}@${destHost}`;

                    return XmlBuilder.dial(transId, source, nextDest);
                }
            }
        }

        const hangupGate = await redisCalls.set(`vc:hangup_done:${transId}`, '1', 'NX', 'EX', 172800);
        if (hangupGate !== 'OK') {
            logger.info({ transId }, 'Ignoring duplicate hangup for transaction');
            return null;
        }

        try {
            let campaignId = null;
            let recordId = null;
            let callId = event.call_id;
            let flowCache = null;

            const isLowBalance = await redisCalls.exists(`vc:low_balance:${transId}`);
            const playbackId = (state && state.playback_id) || transId;
            await redisCalls.del(`vc:low_balance:${transId}`);
            let otherLegCallId = null;

            if (state) {
                if (event.call_id === state.callId && state.patch_callId) {
                    otherLegCallId = state.patch_callId;
                } else if (event.call_id === state.patch_callId && state.callId) {
                    otherLegCallId = state.callId;
                }
            }

            const flowCacheStr = await redisFlow.get(transId);
            if (flowCacheStr) {
                try {
                    flowCache = JSON.parse(flowCacheStr);
                } catch (e) {
                    logger.error({ err: e }, "Failed to parse redisFlow in early hangup");
                }
            }

            if (state && state.campaignId) {
                campaignId = state.campaignId;
                recordId = state.recordId;
                callId = state.callId || callId;
            } else if (flowCache) {
                campaignId = flowCache.campaignId;
                recordId = flowCache.recordId;
            }

            const bparty = (state && state.bparty) || (flowCache && flowCache.bparty) || '';
            const cli = (state && state.cli) || (flowCache && flowCache.cli) || '';
            const campaignName = (state && state.campaignName) || (flowCache && flowCache.campaignName) || '';
            const account = (state && state.accountName) || (flowCache && flowCache.accountName) || '';
            const userHash = (state && state.userHash) || (flowCache && flowCache.userHash) || null;
            const channel = (state && state.channel) || (flowCache && flowCache.channel) || 'WEB';
            const sipgw = (flowCache && flowCache.sipGwHost) || process.env.SIP_GW || '127.0.0.1';
            const direction = (state && state.direction) || 'Out';

            const dialTimeMs = (state && state.dial_time) || (flowCache && flowCache.dial_time);
            const dialTime = dialTimeMs ? new Date(parseInt(dialTimeMs, 10)) : null;

            const ringTimeMs = (state && state.ring_time);
            const ringTime = ringTimeMs ? new Date(parseInt(ringTimeMs, 10)) : null;

            let ringDuration = null;
            const answerTimeMs = (state && state.answer_time);
            const answerTime = answerTimeMs ? new Date(parseInt(answerTimeMs, 10)) : null;

            if (ringTimeMs) {
                const ringStart = parseInt(ringTimeMs, 10);
                if (answerTimeMs) {
                    ringDuration = Math.ceil((parseInt(answerTimeMs, 10) - ringStart) / 1000);
                } else {
                    ringDuration = Math.ceil((Date.now() - ringStart) / 1000);
                }
            }

            const finalState = await BillingService.endBilling(transId);
            const billingType = (finalState && finalState.billing_type) || (state && state.billing_type) || (flowCache && flowCache.billingType) || 'pulse';

            if (finalState && finalState.answer_time) {
                const duration = Math.ceil((Date.now() - parseInt(finalState.answer_time, 10)) / 1000);
                const cost = parseFloat(finalState.total_cost || 0);
                const pulses = parseInt(finalState.last_billed_pulse || 0, 10);
                const dtmfListStr = finalState.dtmf_list || '[]';
                const pulseRate = parseFloat(finalState.pulse_rate || 0) || 0;
                const pulseDuration = parseInt(finalState.pulse_duration || 0, 10) || 0;
                const callState = finalState.flow_state || 'Idle';

                const endTime = new Date();
                try {
                    await pool.query(`
                        INSERT INTO VC_CDR (
                            CampaignId, Campaign_name, ChannelId, bparty_num, aparty_num,
                            PlaybackId, Dial_time, Ring_time, Ring_duration, Answer_time,
                            End_time, Call_state, Flow_level, Pulse_duration, Pulse_rate,
                            Call_duration, Termination_cause, Terminating_party, Terminating_reason, Dtmf_list, Direction,
                            Status, Bill, Pulses, UserHash, Account, SIPGW, Channel_type, billing_type
                        )
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Success', ?, ?, ?, ?, ?, ?, ?)
                    `, [
                        finalState.campaignId || campaignId,
                        campaignName,
                        transId,
                        bparty,
                        cli,
                        playbackId,
                        dialTime,
                        ringTime,
                        ringDuration,
                        answerTime,
                        endTime,
                        callState,
                        callState,
                        pulseDuration,
                        pulseRate,
                        duration,
                        event.cause || null,
                        event.party || null,
                        isLowBalance ? 'low balance' : (event.reason || 'Normal Clearing'),
                        dtmfListStr,
                        direction,
                        cost,
                        pulses,
                        userHash,
                        account,
                        sipgw,
                        channel,
                        billingType
                    ]);
                } catch (err) {
                    logger.error({ err }, 'CDR Insert Error (Completed)');
                    throw err;
                }
            } else if (campaignId) {
                const failReason = event.reason || 'FAILED/NO-ANSWER';
                const pulseRate = parseFloat((flowCache && flowCache.pulseRate) || 0) || 0;
                const pulseDuration = parseInt((flowCache && flowCache.pulseDuration) || 0, 10) || 0;
                const endTime = new Date();

                try {
                    await pool.query(`
                        INSERT INTO VC_CDR (
                            CampaignId, Campaign_name, ChannelId, bparty_num, aparty_num,
                            PlaybackId, Dial_time, Ring_time, Ring_duration, Answer_time,
                            End_time, Call_state, Flow_level, Pulse_duration, Pulse_rate,
                            Call_duration, Termination_cause, Terminating_party, Terminating_reason, Dtmf_list, Direction,
                            Status, Bill, Pulses, UserHash, Account, SIPGW, Channel_type, billing_type
                        )
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'Idle', 'start', ?, ?, 0, ?, ?, ?, '[]', ?, 'Failure', 0, 0, ?, ?, ?, ?, ?)
                    `, [
                        campaignId,
                        campaignName,
                        transId,
                        bparty,
                        cli,
                        playbackId,
                        dialTime,
                        ringTime,
                        ringDuration,
                        endTime,
                        pulseDuration,
                        pulseRate,
                        event.cause || null,
                        event.party || null,
                        (isLowBalance ? 'low balance' : failReason).substring(0, 255),
                        direction,
                        userHash,
                        account,
                        sipgw,
                        channel,
                        billingType
                    ]);
                } catch (err) {
                    logger.error({ err }, 'CDR Insert Error (Failed)');
                    throw err;
                }
            }

            if (campaignId && recordId) {
                await redisActiveCalls.srem(campaignId, recordId);
                await safeClearDialLeg(redisCalls, recordId);
                const finalDialStatus =
                    finalState && finalState.answer_time ? DS.SUCCESS : DS.FAILURE;
                const finalCost = finalState && finalState.total_cost ? parseFloat(finalState.total_cost) : 0.00;
                try {
                    await pool.query('UPDATE Dialing SET Status = ?, Cost = ? WHERE id = ?', [finalDialStatus, finalCost, recordId]);
                } catch (e) {
                    logger.error({ err: e }, 'Queue Cleanup record error');
                }
            }

            await redisCalls.del(transId);
            await redisCalls.del(`vc:answer_claim:${transId}`);
            await redisCalls.del(`vc:incall_claim:${transId}`);
            await redisCalls.del(`vc:billing_closed:${transId}`);
            await redisCalls.del(`vc:billing_final_snap:${transId}`);
            await redisFlow.del(transId);

            if (otherLegCallId) {
                logger.info({ transId, callId: event.call_id, otherLegCallId }, 'One leg of patched call hung up, releasing the other leg');
                return XmlBuilder.rel(transId, otherLegCallId);
            }
        } catch (err) {
            logger.error({ err, transId }, 'handleHangup failed — releasing idempotency gate for retry');
            await redisCalls.del(`vc:hangup_done:${transId}`);
            throw err;
        }

        return null;
    }

    static async handleRinging(event) {
        const transId = event.trans_id;
        const now = Date.now();
        await redisCalls.hset(transId, 'ring_time', String(now));
    }

    static async handleDialled(event) {
        const transId = event.trans_id;
        const newCallId = event.call_id;

        const state = await redisCalls.hgetall(transId);
        if (state && state.flow_json && state.flow_state) {
            try {
                const flowJson = JSON.parse(state.flow_json);
                const node = flowJson.nodes.find(n => n.id === state.flow_state);
                if (node && (node.type === 'call_patch' || node.type === 'dial')) {
                    logger.info({ transId, newCallId }, 'Saving patch_callId for dialled event on call_patch/dial node');
                    await redisCalls.hset(transId, 'patch_callId', newCallId);

                    // Track active patch legs for simultaneous mode
                    let activePatchLegs = [];
                    try {
                        activePatchLegs = JSON.parse(state.active_patch_legs || '[]');
                    } catch (e) {}
                    if (!activePatchLegs.includes(newCallId)) {
                        activePatchLegs.push(newCallId);
                        await redisCalls.hset(transId, 'active_patch_legs', JSON.stringify(activePatchLegs));
                    }

                    return null;
                }
            } catch (e) {
                logger.error({ err: e, transId }, 'Error parsing flow_json in handleDialled');
            }
        }
        return null;
    }

    static async handleIncoming(event) {
        const callId = event.call_id;
        const transId = event.trans_id;
        const rawDest = event.dest || '';
        const rawSource = event.source || '';

        const parseSipUser = (uri) => {
            if (!uri) return '';
            const match = uri.match(/^(?:sip:)?([^@\s]+)/i);
            return match ? match[1] : uri;
        };

        const cleanSource = parseSipUser(rawSource);
        const cleanDest = parseSipUser(rawDest);
        const destNoPlus = cleanDest.startsWith('+') ? cleanDest.substring(1) : cleanDest;
        const destLast10 = destNoPlus.length >= 10 ? destNoPlus.substring(destNoPlus.length - 10) : destNoPlus;

        const [mappings] = await pool.query(
            // `SELECT m.id as mapping_id, m.flow_id, m.cli_numbers,
            //         f.flow_payload as FLOW, f.name as FlowName
            //  FROM flow_cli_mapping m 
            //  INNER JOIN flows f ON (m.flow_id = f.id OR CAST(m.flow_id AS CHAR) = CAST(f.flow_id AS CHAR))
            //  WHERE (
            //     JSON_CONTAINS(CAST(m.cli_numbers AS JSON), JSON_QUOTE(?))
            //     OR JSON_CONTAINS(CAST(m.cli_numbers AS JSON), JSON_QUOTE(?))
            //     OR JSON_CONTAINS(CAST(m.cli_numbers AS JSON), JSON_QUOTE(?))
            //     OR m.cli_numbers LIKE ?
            //     OR m.cli_numbers LIKE ?
            //     OR m.cli_numbers LIKE ?
            //  )
            //  LIMIT 1`,
            `
                SELECT
                    m.id AS mapping_id,
                    m.flow_id,
                    m.cli_numbers,
                    f.flow_payload AS FLOW,
                    f.name AS FlowName
                FROM flow_cli_mapping m
                INNER JOIN flows f
                    ON (
                        m.flow_id = f.id
                        OR CAST(m.flow_id AS CHAR) = CAST(f.flow_id AS CHAR)
                    )
                WHERE (
                    JSON_CONTAINS(m.cli_numbers, JSON_QUOTE(?))
                    OR JSON_CONTAINS(m.cli_numbers, JSON_QUOTE(?))
                    OR JSON_CONTAINS(m.cli_numbers, JSON_QUOTE(?))
                    OR m.cli_numbers LIKE ?
                    OR m.cli_numbers LIKE ?
                    OR m.cli_numbers LIKE ?
                )
                LIMIT 1;`,
            [
                cleanDest,
                destNoPlus,
                `+${destNoPlus}`,
                `%${cleanDest}%`,
                `%${destNoPlus}%`,
                `%${destLast10}%`
            ]
        );

        if (mappings.length === 0) {
            logger.warn({ dest: cleanDest }, 'No flow mapping found in flow_cli_mapping for inbound Extension — writing CDR and releasing call');
            const now = new Date();
            const failReason = 'No flow mapping found';
            try {
                await pool.query(`
                    INSERT INTO VC_CDR (
                        CampaignId, Campaign_name, ChannelId, bparty_num, aparty_num, PlaybackId,
                        Dial_time, Ring_time, Ring_duration, Answer_time, End_time, Call_state,
                        Flow_level, Pulse_duration, Pulse_rate, Call_duration, Termination_cause,
                        Terminating_party, Terminating_reason, Dtmf_list, Direction, Status, Bill, Pulses,
                        UserHash, Account, SIPGW, Channel_type, billing_type
                    ) VALUES (0, 'Inbound No Flow', ?, ?, ?, '', ?, NULL, NULL, NULL, ?, 'Idle', 'start', 10, 0, 0, ?, 'server', ?, '[]', 'In', 'Failure', 0, 0, 'user_default', '', ?, 'WEB', 'pulse')
                `, [
                    transId,
                    cleanDest,
                    cleanSource,
                    now,
                    now,
                    failReason,
                    failReason,
                    process.env.SIP_GW || '127.0.0.1'
                ]);
            } catch (cdrErr) {
                logger.error({ err: cdrErr }, 'Failed to insert no-flow CDR in handleIncoming');
            }
            return XmlBuilder.rel(transId, callId);
        }

        const mapping = mappings[0];
        let flowJson = mapping.FLOW;
        if (typeof flowJson === 'string') {
            try {
                flowJson = JSON.parse(flowJson);
            } catch (e) {
                flowJson = null;
            }
        }
        if (!flowJson || typeof flowJson !== 'object') {
            logger.warn({ dest: cleanDest, flowId: mapping.flow_id }, 'Inbound flow missing or invalid FLOW payload — writing CDR and releasing call');
            const now = new Date();
            const failReason = 'Invalid flow payload';
            try {
                await pool.query(`
                    INSERT INTO VC_CDR (
                        CampaignId, Campaign_name, ChannelId, bparty_num, aparty_num, PlaybackId,
                        Dial_time, Ring_time, Ring_duration, Answer_time, End_time, Call_state,
                        Flow_level, Pulse_duration, Pulse_rate, Call_duration, Termination_cause,
                        Terminating_party, Terminating_reason, Dtmf_list, Direction, Status, Bill, Pulses,
                        UserHash, Account, SIPGW, Channel_type, billing_type
                    ) VALUES (?, ?, ?, ?, ?, '', ?, NULL, NULL, NULL, ?, 'Idle', 'start', 10, 0, 0, ?, 'server', ?, '[]', 'In', 'Failure', 0, 0, 'user_default', '', ?, 'WEB', 'pulse')
                `, [
                    mapping.flow_id || 0,
                    mapping.FlowName || 'Inbound Flow',
                    transId,
                    cleanDest,
                    cleanSource,
                    now,
                    now,
                    failReason,
                    failReason,
                    process.env.SIP_GW || '127.0.0.1'
                ]);
            } catch (cdrErr) {
                logger.error({ err: cdrErr }, 'Failed to insert invalid-flow CDR in handleIncoming');
            }
            return XmlBuilder.rel(transId, callId);
        }

        const userHash = 'user_default';
        const campaignName = mapping.FlowName || `Inbound Flow ${mapping.flow_id}`;
        const campaignId = mapping.flow_id;
        let resolvedSipHost = process.env.SIP_GW || '127.0.0.1';
        if (rawDest && rawDest.includes('@')) {
            const parsedHost = rawDest.split('@')[1].split(':')[0].trim();
            if (parsedHost) resolvedSipHost = parsedHost;
        }

        let sourceHost = '';
        if (rawSource && rawSource.includes('@')) {
            sourceHost = rawSource.split('@')[1].split(':')[0].trim();
        }

        const claimKey = `vc:incall_claim:${transId}`;
        const claimed = await redisCalls.set(claimKey, String(callId || ''), 'NX', 'EX', 86400);
        if (claimed !== 'OK') {
            const dupXml = await DialerHandler._duplicateAnswerResume(transId, callId);
            if (dupXml !== undefined) return dupXml;
            logger.warn({ transId }, 'Duplicate incall — no call state to resume');
            return XmlBuilder.rel(transId, callId);
        }

        const variables = { source: cleanSource, dest: cleanDest, sip_gw_host: resolvedSipHost, source_host: sourceHost };
        const inboundAppId = process.env.APP_ID || 'app';

        await redisCalls.hmset(transId, {
            callId: callId,
            campaignId: campaignId,
            userHash,
            app_id: inboundAppId,
            flow_state: 'start',
            flow_started: '0',
            variables: JSON.stringify(variables),
            flow_json: JSON.stringify(flowJson),
            bparty: cleanDest,
            cli: cleanSource,
            sipGwHost: resolvedSipHost,
            sourceHost: sourceHost,
            campaignName: campaignName,
            accountName: '',
            channel: 'WEB',
            dial_time: String(Date.now()),
            direction: 'In',
            billing_type: 'pulse'
        });

        return XmlBuilder.answer(transId, callId, inboundAppId);
    }

    static async handleAnswered(event) {
        const transId = event.trans_id || '0';
        const callId = event.call_id;

        logger.info({ transId, callId }, 'Received answered event from gateway');

        const state = await redisCalls.hgetall(transId);
        if (!state || state.direction !== 'In') {
            return null;
        }

        if (state.flow_started === '1') {
            logger.info({ transId }, 'Flow already started for this call, ignoring duplicate answered event');
            return null;
        }

        const inboundAppId = state.app_id || process.env.APP_ID || 'app';
        const recordFile = `/home/test_nfs/recordings/${transId}.wav`;
        return XmlBuilder.record(transId, callId, recordFile, inboundAppId);
    }
}

module.exports = DialerHandler;