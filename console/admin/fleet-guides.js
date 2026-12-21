// Read-only presentation. The device catalog owns codes, symptoms and playbooks.
// Only reviewed cases may be supplied here. Never use report suggestions as cases.
import { h } from '../lib/ui.js';

const modules = {
  cloud:'云服务', remote:'远程控制', memory:'内存', network:'网络', camera_hw:'相机硬件',
  disk:'磁盘', config:'配置', camera_driver:'相机驱动', system_kernel:'系统内核', record:'录像',
  camera:'摄像头', preview:'预览', ai:'算法', storage:'存储', watchdog:'看门狗', index:'索引',
  audio:'音频', ota:'固件升级', web:'网页', webrtc:'WebRTC', rtsp:'RTSP', agora:'声网',
  foxglove:'Foxglove', openai:'对话', serial:'串口', soak:'稳定性测试', thermal:'温度',
};
const levels = {critical:'严重', error:'错误', warn:'警告', info:'提示'};
const label = (dict,key,zh) => zh && Object.hasOwn(dict,key) ? dict[key] : key;
const local = (f,key,zh) => f[key+'_i18n']?.[zh?'zh':'en'] || f[key];
const text = value => typeof value==='string' ? value.trim() : '';
const lower = value => text(value).toLowerCase();
const versionKey = value => lower(value).replace(/^v(?=\d)/,'');

// Each entry separates plausible causes, a read-only check, recovery evidence
// and an engineering check. Exact codes take precedence over module guidance.
const guides = new Map();
function guide(keys,cause,check,recovery,technical) {
  for (const key of keys.split(' ')) guides.set(key,{cause,check,recovery,technical});
}
guide('KER_FATAL_SIGNAL',
  ['进程可能因非法内存访问或主动中止退出，需结合崩溃栈定位。','Invalid memory access or a process abort is possible. A stack trace is needed.'],
  ['记录中断前的操作、通道和时间。保留同一时段的日志包，交研发核对。','Note the last action, channel and interruption time. Preserve the matching log batch for engineering.'],
  ['后续同类操作期间进程持续运行，画面和录像连续，没有新崩溃。','During comparable use the process stays up, video and recording continue, and no new crash appears.'],
  ['对齐 crash.log 最后一个 FATAL、PID 和 restart_events.jsonl，用同一构建的符号解析栈。','Correlate the last FATAL in crash.log with PID and restart_events.jsonl. Symbolicate using the matching build.']);
guide('system_kernel watchdog SOAK_PROC_DEAD',
  ['启动环节异常、进程退出或看门狗状态变化。','Startup failure, a process exit or a watchdog state change.'],
  ['对照离线时间和恢复时间，记录是否反复掉线、所有通道是否同时受影响。','Compare outage and recovery times. Note repeated disconnects and whether all channels were affected.'],
  ['设备稳定在线，进程和系统运行时间持续增加，看门狗状态正常。','Device stays online, system and process uptime increase, and watchdog status is normal.'],
  ['对齐 bootId、进程退出码、系统运行时间和看门狗日志，区分整机复位与进程退出。','Compare boot ID, exit status, uptime and watchdog events to distinguish a system reset from a process exit.']);
guide('record SOAK_REC_STALL SOAK_REC_DEGRADE SOAK_RESTART_RECOVERY',
  ['视频帧中断、封装异常或录像盘不可写。','Missing frames, a media container error or unavailable storage.'],
  ['核对录像模式和受影响的通道。查看最近两个已结束的片段能否播放，并记录可用空间。','Check the recording mode and channel. Check playback of the last two completed clips and note free space.'],
  ['该模式下有新片段生成，时长符合设置，能从头播放到末尾。','New clips in that mode have the expected duration and play through to the end.'],
  ['按通道对齐 FPS、关键帧、MP4 开关段、写盘错误及索引时间。','Align channel FPS, keyframes, MP4 segment boundaries, write errors and index times.']);
guide('REC_SNAPSHOT_FAIL SNAP_VALVE_PULL_TIMEOUT SNAP_WRITE_INCOMPLETE',
  ['抓拍时没有可用帧或图片未完整写入。','A frame was unavailable or the image write was incomplete.'],
  ['对比同通道的预览和最近抓拍图，记录图片时间、大小和剩余空间。','Compare the channel preview with its latest snapshot. Note image time, size and free space.'],
  ['后续抓拍图可完整打开，时间和通道正确。','Subsequent snapshots open completely with the expected time and channel.'],
  ['核对取帧超时、编码结果和实际写入字节数。','Check frame timeouts, encoder output and bytes written.']);
guide('index',
  ['索引库占用、存储异常或时间偏差可能使列表缺项。','A database lock, storage issue or clock offset may cause missing entries.'],
  ['核对设备时间、录像日期和通道。对照列表空档与已有片段，保留原始文件。','Check device time, date and channel. Compare list gaps with existing clips and preserve the original files.'],
  ['新片段可按正确时间查询并播放，后续没有新增索引错误。','New clips appear at the right time and play, with no further index errors.'],
  ['对照 LevelDB 打开、锁占用、剩余空间、时钟和写入结果，区分文件缺失与索引遗漏。','Inspect LevelDB open and lock status, disk space, device time and write results. Compare files against index entries.']);
guide('disk storage',
  ['容量不足、挂载异常或介质进入只读状态。','Low free space, a mount failure or read-only media.'],
  ['分别记录录像盘和系统盘的可用空间、只读标记及最后可播放时间。保留已有录像。','Record free space on the media and system volumes separately, read-only status and last playable time. Preserve recordings.'],
  ['目标盘可写、可用空间稳定，新的录像段持续生成且能播放。','The target volume is writable, free space stabilizes and new clips keep appearing and playing.'],
  ['核对挂载点、I/O 错误、可用空间变化和正常循环清理记录。','Compare mount points, I/O errors, free-space trends and routine retention events.']);
guide('network remote SOAK_CMD_ROUNDTRIP',
  ['上行链路、域名解析、设备时钟或云连接异常。','Uplink, DNS, device clock or cloud connectivity issues.'],
  ['对比本地访问和远程在线状态，查看同一批次的 IPv4 与 MQTT 状态，记录断线时长。','Compare local access with remote presence. Note IPv4 and MQTT states in the same batch and outage duration.'],
  ['本地和远程状态均正常，后续状态查询有响应，连接稳定。','Local and remote status are normal, later status queries respond and the connection remains stable.'],
  ['按时间核对链路、DNS、时钟、TLS 和 MQTT 会话，再看请求与响应是否对应。','Check link, DNS, time, TLS and MQTT session events in order. Correlate requests and responses.']);
guide('camera camera_hw camera_driver SYS_MEDIA_DEGRADED',
  ['传感器链路、相机占用、采集格式或视频管线可能异常。','Sensor link, camera contention, capture format or video pipeline issues.'],
  ['记录黑屏或卡帧的通道，对比其他通道的实时画面、帧率和同期录像。','Identify black or frozen channels. Compare preview, frame rate and recordings with other channels at the same time.'],
  ['受影响通道持续出新帧，帧率稳定，已启用的录像可播放。','Affected channels deliver fresh frames at a stable rate and enabled recordings play.'],
  ['核对相机节点、传感器超时、协商格式、GStreamer 状态和最后帧时间。','Check camera nodes, sensor timeouts, negotiated format, GStreamer state and last-frame time.']);
guide('ota',
  ['下载不完整、存储不足、包不匹配或安装后健康检查异常。','Incomplete download, low storage, an incompatible package or a failed post-install health check.'],
  ['记录当前版本、目标版本、任务时间和回执。保留现场，等待发布人员核对，勿重复下发。','Record current and target versions, job time and receipt. Wait for release review without resubmitting.'],
  ['核对最终回执、实际运行版本和核心功能。已回滚仅说明退回旧版，目标版本仍待验证。','Verify the final receipt, running version and core functions. A rollback leaves the target version unverified.'],
  ['关联任务 ID、下载字节数、校验结果、启动次数和回执时间，区分下载、应用与回滚。','Correlate job ID, downloaded bytes, verification result, boot attempts and receipt time to identify the failed phase.']);
guide('thermal SOAK_TEMP_HIGH',
  ['持续高负载或散热条件变化。','Sustained load or a change in cooling conditions.'],
  ['记录峰值温度、持续时长和当时的任务。若告警持续，立即联系现场负责人。','Note peak temperature, duration and active tasks. Contact the site lead immediately if the alert persists.'],
  ['同等负载下连续采样回到设备规定范围，未再出现温度告警。','Repeated readings under comparable load stay in the specified range with no new thermal alert.'],
  ['按时间对齐热区读数、负载和降频记录，区分瞬时峰值和持续过热。','Align thermal zone readings, workload and throttling events to separate spikes from sustained heat.']);
guide('memory KER_OOM_KILL SOAK_RSS_LEAK SOAK_RSS_BAND',
  ['并发任务占用、缓存增长或进程内存持续增加。单次读数无法确认泄漏。','Concurrent tasks, cache growth or increasing process memory. A single sample cannot establish a leak.'],
  ['对比相同负载下的多次可用内存，记录预览、录像和回放的时间及有无掉线。','Compare several available-memory readings under similar load. Note preview, recording, playback and outage times.'],
  ['相近负载下内存趋势稳定，服务持续运行，无新增内存告警或异常退出。','Under comparable load memory stabilizes and the service runs without new memory alerts or unexpected exits.'],
  ['对齐同一 PID 的 RSS、匿名页、系统可用内存和内核 OOM 记录。','Align RSS and anonymous memory for the same PID with system available memory and kernel OOM events.']);
guide('cloud',
  ['上传链路、云端凭证、视频分片或列表更新可能异常。','Upload connectivity, cloud credentials, fragments or listing delays.'],
  ['对比同一时段本地与云端录像，分别记录列表、缩略图和实际播放结果。','Compare local and cloud recordings for the same period. Note listing, thumbnail and playback results separately.'],
  ['后续云录像时长符合预期，列表与缩略图正常，实际可播放。','New cloud clips have the expected duration, appear with thumbnails and play successfully.'],
  ['按上传窗口关联 put、ACK、建档、缩略图响应和播放时间线。','Correlate put and ACK counts, metadata creation, thumbnail responses and playback by upload window.']);
guide('CR_HEALTHY',
  ['这是云录像组件就绪的状态提示。','This reports that the cloud recording producer is ready.'],
  ['没有异常时无需处理。若反馈无法播放，请记录对应的云录像时间。','No action is needed without symptoms. For playback issues record the cloud clip time.'],
  ['组件保持就绪，相关云录像可播放。','The producer stays ready and the relevant cloud clip plays.'],
  ['若有播放问题，核对同一上传窗口的分片回执和建档结果。','For playback issues check fragment receipts and metadata for the same upload window.']);
guide('preview webrtc rtsp agora REC_PLAYBACK_START_FAIL SOAK_RTSP_FAIL',
  ['会话建立失败、网络不稳或源通道无流。','Session setup, connectivity or source stream issues.'],
  ['记录直播或回放、通道、网络类型。对比同通道本地画面和已完成录像。','Record live or playback mode, channel and network type. Compare local video with completed clips on that channel.'],
  ['同通道可正常进入会话，画面持续更新，回放进度正常。','The same channel connects, frames keep updating and playback advances normally.'],
  ['关联会话建立、首帧、收流统计和退出原因，核对实际使用的传输方式。','Correlate session setup, first frame, receive statistics and exit reason for the transport in use.']);
guide('OTA_SHA256_MISMATCH OTA_PKG_TOO_SMALL',
  ['收到的升级文件可能不完整，或与该任务指定的文件不一致。','The download may be incomplete or different from the file specified by this job.'],
  ['暂停后续下发，记录任务编号、目标版本和失败时间，交发布人员核对。','Hold further dispatches. Record the job ID, target version and failure time for release review.'],
  ['发布人员确认文件来源、大小和校验值均匹配，另行核对安装回执和运行版本。','Release staff confirm artifact origin, size and digest. Verify installation receipt and running version separately.'],
  ['对照任务元数据与下载文件的字节数、摘要和响应类型，保留失败记录。不得跳过校验。','Compare job metadata with the download size, digest and response type. Preserve failure records and keep validation enabled.']);
guide('HW_NET_CLOCK_SKEW IDX_CLOCK_REFUSE_WRITE IDX_REFUSE_BAD_CLOCK CR_HEALER_CLOCK_WAIT',
  ['设备时钟尚未同步，时间偏差可能影响鉴权或录像索引。','Clock synchronization may be pending. A time offset can affect authentication or recording indexes.'],
  ['对照设备显示时间和当地时间，记录时区、偏差及最后联网时间。','Compare displayed and local time. Note the time zone, offset and last connection.'],
  ['设备时间准确且持续同步，相关云连接或新录像查询正常。','Time remains synchronized and the affected cloud connection or new recording lookup works.'],
  ['核对 RTC、NTP 状态、日志时间和文件时间，确认时区显示差异。','Compare RTC, NTP status, log and file timestamps. Account for display time zones.']);
guide('HW_NET_TLS_CERT REMOTE_MQTT_CERT_SKIP REMOTE_PROVISION_FAIL S3_MTLS_INIT_FAIL S3_MTLS_OR_X509_FAIL',
  ['设备身份资料未就绪、时间偏差或服务区域不匹配。','Device identity may be unavailable, clocks may differ or the service region may be wrong.'],
  ['记录设备所在区域、时间与报错阶段。请勿收集或转发私钥、口令和访问令牌。','Note the region, time and failed stage. Never collect or forward private keys, passwords or access tokens.'],
  ['设备身份验证成功，受影响的云功能连续可用。','Device authentication succeeds and the affected cloud feature stays available.'],
  ['只核对注册状态、证书有效期、读取权限与端点所属区域，日志需脱敏。','Check enrollment, validity dates, read permissions and endpoint region. Redact logs.']);
guide('ai openai',
  ['输入画面、算法资源或结果输出链路异常。','Input video, model resources or the result pipeline may be affected.'],
  ['对比原始画面和识别结果，记录受影响功能、通道及首次异常时间。','Compare input video with results. Note the affected function, channel and first occurrence.'],
  ['画面持续更新，相同场景下已启用的功能可正常返回结果。','Frames continue updating and enabled features return results under comparable conditions.'],
  ['按时间核对输入帧、模型加载、推理和结果输出各阶段日志。','Correlate input frames, model loading, inference and output events.']);
guide('audio',
  ['音频源、编码或封装过程出现异常。','Audio capture, encoding or muxing may be affected.'],
  ['确认是否启用录音，对比预览和已结束录像的声音，记录异常时段。','Check whether audio is enabled. Compare preview and completed clip audio and note the affected interval.'],
  ['启用音频的片段声音连续，与画面同步。','Audio-enabled clips have continuous sound synchronized with video.'],
  ['核对 PCM 输入、AAC 编码参数、时间戳和音轨写入状态。','Compare PCM input, AAC parameters, timestamps and audio track writes.']);
guide('config serial HW_CONFIG_CAMERA_COUNTS',
  ['配置项、设备能力或配置保存状态可能不一致。','Settings may not match device capabilities or saved values.'],
  ['记录字段名称和实际显示值，核对最近一次变更时间。隐藏口令及个人资料。','Note field names, displayed values and the last change time. Hide passwords and personal details.'],
  ['读取到的配置符合设备规格，相关功能表现正常。','Reported settings match device specifications and the affected function works.'],
  ['核对同一版本的配置键、解析日志、读回值和存储状态。','Check configuration keys for this build, parser logs, readback values and storage status.']);
guide('web foxglove soak',
  ['服务未就绪、访问条件不满足或请求未成功返回。','The service may not be ready, access conditions may be unmet or requests may fail.'],
  ['记录访问入口、网络环境和报错时间，对比其他只读页面是否可用。','Note the entry point, network and failure time. Check whether other read-only views work.'],
  ['同一入口可访问并返回有效数据，后续状态查询正常。','The same entry point returns valid data and later status checks succeed.'],
  ['核对服务启动、端口监听、请求时间和返回状态。','Check service startup, listening ports, request time and response status.']);
guide('default',
  ['可能与模块当前状态、配置或依赖有关，具体原因需核实。','Module state, configuration or a dependency may be involved. The cause needs verification.'],
  ['记录当时操作、预期和实际表现，对比受影响范围和最后正常时间。','Record the action, expected and observed behavior, affected scope and last known good time.'],
  ['相同场景下功能恢复，后续采样未再出现相同异常。','The feature works under comparable conditions and later samples show no recurrence.'],
  ['按故障时间核对下列证据和首条异常前后的模块日志，确认影响范围。','Compare the evidence below with module logs around the first occurrence and verify scope.']);

const advice = f => guides.get(f.code) || guides.get(f.module) || guides.get('default');
const list = catalog => Array.isArray(catalog) ? catalog.filter(f=>text(f?.code)) : [];

function related(cases,code,model,version) {
  const sameModel = lower(model), sameVersion = versionKey(version);
  return cases.filter(c=>c?.code===code && text(c.solution)).map(c=>{
    const modelMatch = sameModel && sameModel===lower(c.model);
    const versionMatch = sameVersion && sameVersion===versionKey(c.version);
    return {c,score:(modelMatch?2:0)+(versionMatch?1:0)};
  }).sort((a,b)=>b.score-a.score || (Date.parse(b.c.at)||0)-(Date.parse(a.c.at)||0));
}

function panel(f,zh,cases,version,model,inList) {
  const t = (cn,en)=>zh?cn:en;
  const {code,module,severity} = f;
  const profile = advice(f);
  const hint = name => profile[name][zh?0:1];
  const matches = related(cases,code,model,version);
  const steps = local(f,'playbook',zh) || [];
  const hasChinese = !zh && /[\u4e00-\u9fff]/.test(steps.join(' '));
  const field = (name,value) => h('div',{},h('dt',{},name),h('dd',{},value));
  const heading = local(f,'title',zh) || code;
  const examples = [t('仅同码','Code only'),t('同版本','Version match'),t('同型号','Model match'),t('同型号及版本','Model and version match')];
  const escalation = severity==='critical' || code==='OTA_SHA256_MISMATCH'
    ? t('立即联系技术支持，附故障时间、设备型号、固件版本和脱敏日志。','Contact engineering now with time, device model, firmware version and redacted logs.')
    : t('若影响使用或重复出现，提交发生时间、操作记录和脱敏日志。','If the issue affects use or recurs, provide the time, actions and redacted logs.');
  return h('details',{class:'fg-guide'},
    h('summary',{},inList ? h('span',{class:'fg-entry'},
      h('strong',{},heading),h('code',{},code),
      h('span',{class:'fw-muted'},label(modules,module,zh)||'—'),
      h('span',{class:'fw-badge '+({critical:'fw-issue',error:'fw-waiting',warn:'fw-review'}[severity]||'')},
        label(levels,severity,zh)||'—')) : t('查看排查指南','Troubleshooting guide')+' · '+code),
    h('div',{class:'fg-body'},
      h('div',{class:'fw-between'},h('strong',{},t('客服排查建议','Support guidance')),
        h('span',{class:'fw-muted'},t('故障码不能单独确认根因','A fault code alone cannot establish the cause'))),
      h('dl',{},
        field(t('现象','Symptom'),local(f,'summary',zh)||t('目录暂无此码，请核对原始日志。','No catalog description. Check the original log.')),
        field(t('可能原因','Possible cause'),hint('cause')),
        field(t('现场核对','What to check'),hint('check')),
        field(t('恢复依据','Recovery evidence'),hint('recovery')),
        field(t('转交条件','Escalation'),escalation),
        field(t('版本依据','Version evidence'),[text(model),text(version)||
          t('暂无本次设备版本信息','No incident version provided')].filter(Boolean).join(' · '))),
      h('details',{class:'fg-tech'},
        h('summary',{},t('技术排查与取证','Engineering checks and evidence')),
        h('p',{},t('以下仅供技术人员核查。变更操作需另行授权。','For engineering review. Changes require separate authorization.')),
        h('p',{},hint('technical')),
        h('p',{},h('strong',{},t('待核对证据 · ','Evidence to collect · ')),f.evidence?.join(' · ')||t('时间、通道、前后日志','Time, channel and surrounding logs')),
        steps.length ? h('details', {open:!hasChinese},
          h('summary',{},hasChinese?'Catalog playbook (Chinese source)':t('目录排查步骤','Catalog playbook')),
          h('ol',{},...steps.map(step=>h('li',{},step)))) : null),
      h('details',{class:'fg-cases'},
        h('summary',{},t('已审核案例','Reviewed cases')+' · '+matches.length),
        h('p',{},matches.length ? t('案例仅记录历史处置，不能据此推断受影响版本或直接套用方案。','Past outcomes do not establish affected versions. Verify applicability before use.') :
          t('暂无同码已审核案例。','No reviewed cases for this code.')),
        ...matches.map(({c,score})=>h('article',{},h('strong',{},text(c.title)||text(c.id)),
          h('div',{class:'fw-muted'},[examples[score],text(c.model),text(c.version),text(c.at)].filter(Boolean).join(' · ')),
          h('p',{},text(c.solution)))))));
}

export function guidePanel({catalog,code,zh,cases=[],version='',model=''}) {
  return panel(list(catalog).find(f=>f.code===code)||{code},zh,cases,version,model,false);
}

export function knowledgeBase({state,catalog,zh,cases=[],render}) {
  const t = (cn,en)=>zh?cn:en;
  const data = list(catalog);
  const options = (state.fleetUI||state).guideFilter ||= {q:'',module:'',severity:'',page:0};
  const size = 12;
  const index = data.map(f=>({f,keywords:[
    f.code,f.module,f.severity,modules[f.module],levels[f.severity],f.vendorStatus,
    ...Object.values(f.title_i18n||{}),...Object.values(f.summary_i18n||{}),f.title,f.summary,
    ...(f.evidence||[]),...Object.values(advice(f)).flat(),
  ].join(' ').toLowerCase()}));
  function results() {
    const words = lower(options.q).split(/\s+/);
    const rows = index.filter(({f,keywords})=>(!options.module || f.module===options.module) &&
      (!options.severity || f.severity===options.severity) && words.every(w=>keywords.includes(w)));
    const pages = Math.ceil(rows.length/size);
    const page = options.page = Math.min(options.page,Math.max(0,pages-1));
    const turn = (delta,title,disabled)=>h('button',{type:'button',class:'gbtn btn-sm',disabled,
      onclick:()=>{options.page+=delta; refresh();}},title);
    return h('div',{class:'fg-results'},
      h('div',{class:'fw-between'},h('span',{role:'status',class:'fw-muted'},
        t('匹配 ','Matches ')+rows.length+' / '+data.length),
        pages>1?h('div',{class:'fw-controls'},turn(-1,t('上一页','Previous'),page===0),
          h('span',{},(page+1)+' / '+pages),turn(1,t('下一页','Next'),page===pages-1)):null),
      ...rows.slice(page*size,page*size+size).map(({f})=>panel(f,zh,cases,'','',true)),
      rows.length?null:h('div',{class:'fw-empty'},data.length?t('未找到匹配项，请调整筛选条件。','No matches. Try changing filters.'):
        t('故障目录暂不可用，请刷新重试。','Catalog unavailable. Refresh to retry.')));
  }
  // Keep the input and its composition/caret intact during incremental search.
  const body = h('div',{},results());
  function refresh() { body.replaceChildren(results()); }
  const change = key=>e=>{options[key]=e.target.value; options.page=0; refresh();};
  const select = (key,title,dict)=>h('label',{},title,h('select',{'aria-label':title,onchange:change(key)},
    h('option',{value:''},t('全部','All')),
    ...[...new Set(data.map(f=>f[key]).filter(Boolean))].sort().map(value=>
      h('option',{value,selected:value===options[key]},label(dict,value,zh)))));
  const prompt = t('故障码、现象或关键词','Code, symptom or keyword');
  return h('section',{class:'glass fw-panel fg-library'},
    h('div',{class:'fw-between'},h('h3',{},t('故障知识库','Fault knowledge base')),
      h('span',{class:'fw-muted'},t('来源 · 设备故障目录与已审核案例','Sources · Device catalog and reviewed cases'))),
    h('div',{class:'fw-filters'},
      h('input',{type:'search',placeholder:prompt,'aria-label':prompt,value:options.q,oninput:change('q')}),
      select('module',t('模块','Module'),modules),select('severity',t('级别','Severity'),levels),
      h('button',{class:'gbtn btn-sm',type:'button',onclick:()=>{
        Object.assign(options,{q:'',module:'',severity:'',page:0});render();
      }},t('清空筛选','Clear filters'))),body);
}
