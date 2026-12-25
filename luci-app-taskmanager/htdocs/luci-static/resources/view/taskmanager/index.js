'use strict';
'require view';
'require rpc';
'require poll';
'require ui';
'require dom';

var HISTORY_LEN = 60;
var textCollator = (typeof Intl !== 'undefined' && Intl.Collator)
	? new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
	: null;

var callStats = rpc.declare({
	object: 'luci.taskmanager',
	method: 'stats',
	expect: {}
});

var callProcesses = rpc.declare({
	object: 'luci.taskmanager',
	method: 'processes',
	expect: {}
});

var callKill = rpc.declare({
	object: 'luci.taskmanager',
	method: 'kill',
	params: [ 'pid', 'signal' ],
	expect: {}
});

function clamp(v, lo, hi) {
	return Math.max(lo, Math.min(hi, v));
}

function formatFreq(khz) {
	if (!khz || khz <= 0) return '--';
	if (khz >= 1000000) return (khz / 1000000).toFixed(2) + ' GHz';
	return Math.round(khz / 1000) + ' MHz';
}

function formatFreqShort(khz) {
	if (!khz || khz <= 0) return '--';
	if (khz >= 1000000) return (khz / 1000000).toFixed(2) + 'G';
	return Math.round(khz / 1000) + 'M';
}

function formatCpuRange(cpus) {
	if (!cpus || !cpus.length) return '';
	if (cpus.length === 1) return String(cpus[0]);
	var sorted = cpus.toSorted(function(a, b) { return a - b; });
	var contiguous = true;
	for (var i = 1; i < sorted.length; i++) {
		if (sorted[i] !== sorted[i - 1] + 1) {
			contiguous = false;
			break;
		}
	}
	return contiguous ? (sorted[0] + '-' + sorted[sorted.length - 1]) : sorted.join(',');
}

function clusterRoleText(role) {
	if (role === 'big') return _('Big');
	if (role === 'little') return _('Little');
	if (role === 'mid') return _('Mid');
	return 'CPU';
}

function computeClusterTelemetry(prevClusters, curClusters) {
	var list = Array.isArray(curClusters) ? curClusters : [];
	var prevMap = {};
	if (Array.isArray(prevClusters)) {
		for (var p = 0; p < prevClusters.length; p++)
			prevMap[prevClusters[p].id] = prevClusters[p];
	}

	var coreFreqMap = {};
	var coreRoleMap = {};
	var isHetero = false;
	var enriched = [];

	for (var i = 0; i < list.length; i++) {
		var c = list[i];
		var pc = prevMap[c.id];
		var effKhz = c.cur_khz || 0;
		var peakKhz = effKhz;
		var weighted = false;

		if (c.time_in_state && pc && pc.time_in_state) {
			var sumW = 0;
			var sumT = 0;
			var maxF = 0;
			var keys = Object.keys(c.time_in_state);
			for (var k = 0; k < keys.length; k++) {
				var fStr = keys[k];
				var dt = Math.max(0, (c.time_in_state[fStr] || 0) - (pc.time_in_state[fStr] || 0));
				if (dt > 0) {
					var fVal = Number(fStr);
					sumW += fVal * dt;
					sumT += dt;
					if (fVal > maxF) maxF = fVal;
				}
			}
			if (sumT > 0) {
				effKhz = Math.round(sumW / sumT);
				peakKhz = maxF;
				weighted = true;
			}
		}

		if (c.role === 'big' || c.role === 'little' || c.role === 'mid')
			isHetero = true;

		var cpus = c.cpus || [];
		for (var j = 0; j < cpus.length; j++) {
			coreFreqMap[cpus[j]] = effKhz;
			coreRoleMap[cpus[j]] = c.role;
		}

		enriched.push({
			id: c.id,
			cpus: cpus,
			role: c.role || 'uniform',
			cur_khz: c.cur_khz || 0,
			eff_khz: effKhz,
			peak_khz: peakKhz,
			max_khz: c.max_khz || 0,
			min_khz: c.min_khz || 0,
			governor: c.governor || '',
			weighted: weighted
		});
	}

	// Display order: big -> mid -> little -> uniform (by max_khz desc)
	var rank = { big: 0, mid: 1, little: 2, uniform: 3 };
	enriched.sort(function(a, b) {
		var ra = rank[a.role] != null ? rank[a.role] : 3;
		var rb = rank[b.role] != null ? rank[b.role] : 3;
		if (ra !== rb) return ra - rb;
		return (b.max_khz || 0) - (a.max_khz || 0);
	});

	return {
		clusters: enriched,
		isHetero: isHetero,
		coreFreqMap: coreFreqMap,
		coreRoleMap: coreRoleMap
	};
}

function pickCpuTemp(temps) {
	if (!Array.isArray(temps) || temps.length === 0)
		return null;
	var bestCpu = null;
	var hottest = temps[0];
	for (var i = 0; i < temps.length; i++) {
		var t = temps[i];
		if (t.temp_c > hottest.temp_c)
			hottest = t;
		var lbl = (t.label || '').toLowerCase();
		if (/cpu|soc|core|pkg|k10|zen|die/.test(lbl) && !/gpu/.test(lbl)) {
			if (!bestCpu || t.temp_c > bestCpu.temp_c)
				bestCpu = t;
		}
	}
	return bestCpu || hottest;
}

function formatBytesKB(kb) {
	if (kb == null || isNaN(kb)) return '--';
	if (kb >= 1048576) return (kb / 1048576).toFixed(2) + ' GB';
	if (kb >= 1024) return (kb / 1024).toFixed(1) + ' MB';
	return Math.round(kb) + ' KB';
}

function formatBytesTotal(bytes) {
	if (bytes == null || isNaN(bytes)) return '0 B';
	var units = [ 'B', 'KB', 'MB', 'GB', 'TB' ];
	var i = 0;
	var v = bytes;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i++;
	}
	return (i === 0 ? Math.round(v) : v.toFixed(i >= 3 ? 2 : 1)) + ' ' + units[i];
}

function formatBitrate(bps) {
	if (!bps || bps < 0) return '0 bps';
	if (bps >= 1e9) return (bps / 1e9).toFixed(2) + ' Gbps';
	if (bps >= 1e6) return (bps / 1e6).toFixed(2) + ' Mbps';
	if (bps >= 1e3) return (bps / 1e3).toFixed(1) + ' Kbps';
	return Math.round(bps) + ' bps';
}

function formatUptime(sec) {
	sec = Math.max(0, Math.floor(sec || 0));
	var d = Math.floor(sec / 86400);
	var h = Math.floor((sec % 86400) / 3600);
	var m = Math.floor((sec % 3600) / 60);
	var s = sec % 60;
	var pad = function(n) { return (n < 10 ? '0' : '') + n; };
	return d + ':' + pad(h) + ':' + pad(m) + ':' + pad(s);
}

function formatRate(val) {
	if (val == null || isNaN(val) || val < 0) return '--';
	if (val >= 1e6) return (val / 1e6).toFixed(2) + 'M/s';
	if (val >= 1e3) return (val / 1e3).toFixed(1) + 'K/s';
	return Math.round(val) + '/s';
}

function niceNetMax(bps) {
	var steps = [
		100e3, 500e3, 1e6, 5e6, 10e6, 25e6, 50e6, 100e6,
		250e6, 500e6, 1e9, 2.5e9, 5e9, 10e9
	];
	for (var i = 0; i < steps.length; i++) {
		if (bps <= steps[i] * 0.92)
			return steps[i];
	}
	return Math.ceil(bps / 1e9) * 1e9;
}

function computeCpuDelta(prev, cur) {
	if (!prev || !cur) {
		return { total: 0, user: 0, kernel: 0, sys: 0, iowait: 0, irq: 0 };
	}
	var dUser = Math.max(0, (cur.user + cur.nice) - (prev.user + prev.nice));
	var dSys = Math.max(0, cur.system - prev.system);
	var dIrq = Math.max(0, (cur.irq + cur.softirq) - (prev.irq + prev.softirq));
	var dIo = Math.max(0, cur.iowait - prev.iowait);
	var dSteal = Math.max(0, cur.steal - prev.steal);
	var dIdle = Math.max(0, cur.idle - prev.idle);
	var dAll = dUser + dSys + dIrq + dIo + dSteal + dIdle;
	if (dAll <= 0) {
		return { total: 0, user: 0, kernel: 0, sys: 0, iowait: 0, irq: 0 };
	}
	var active = dAll - dIdle - dIo;
	return {
		total: clamp((active / dAll) * 100, 0, 100),
		user: clamp((dUser / dAll) * 100, 0, 100),
		kernel: clamp(((dSys + dIrq) / dAll) * 100, 0, 100),
		sys: clamp((dSys / dAll) * 100, 0, 100),
		iowait: clamp((dIo / dAll) * 100, 0, 100),
		irq: clamp((dIrq / dAll) * 100, 0, 100)
	};
}

function svgEl(pathD, viewBox) {
	var ns = 'http://www.w3.org/2000/svg';
	var svg = document.createElementNS(ns, 'svg');
	svg.setAttribute('viewBox', viewBox || '0 0 24 24');
	svg.setAttribute('fill', 'none');
	svg.setAttribute('stroke', 'currentColor');
	svg.setAttribute('stroke-width', '1.8');
	svg.setAttribute('stroke-linecap', 'round');
	svg.setAttribute('stroke-linejoin', 'round');
	var paths = Array.isArray(pathD) ? pathD : [ pathD ];
	for (var i = 0; i < paths.length; i++) {
		var p = document.createElementNS(ns, 'path');
		p.setAttribute('d', paths[i]);
		svg.appendChild(p);
	}
	return svg;
}

function getCssVar(el, name, fallback) {
	if (!el) return fallback;
	var v = getComputedStyle(el).getPropertyValue(name);
	return (v && v.trim()) ? v.trim() : fallback;
}

function heatBg(pct, isDark) {
	if (pct < 1) return '';
	var alpha = clamp(0.08 + (pct / 100) * 0.55, 0.08, 0.62);
	return isDark
		? 'rgba(255, 185, 0, ' + (alpha * 0.65).toFixed(2) + ')'
		: 'rgba(255, 185, 0, ' + alpha.toFixed(2) + ')';
}

function loadPrefs() {
	try {
		var raw = window.localStorage && window.localStorage.getItem('luci_taskmanager_prefs');
		return raw ? JSON.parse(raw) : {};
	} catch (e) {
		return {};
	}
}

function savePrefs(patch) {
	try {
		if (!window.localStorage) return;
		var cur = loadPrefs();
		var keys = Object.keys(patch);
		for (var i = 0; i < keys.length; i++)
			cur[keys[i]] = patch[keys[i]];
		window.localStorage.setItem('luci_taskmanager_prefs', JSON.stringify(cur));
	} catch (e) {
		// Ignore storage quota / private mode errors
	}
}

function parseRgbLuminance(colorStr) {
	if (!colorStr) return null;
	var m = colorStr.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)/);
	if (!m) return null;
	var alpha = (m[4] != null) ? parseFloat(m[4]) : 1;
	if (alpha <= 0.15) return null;
	return (0.299 * parseInt(m[1], 10) + 0.587 * parseInt(m[2], 10) + 0.114 * parseInt(m[3], 10)) / 255;
}

return view.extend({
	handleSaveApply: null,
	handleSave: null,
	handleReset: null,

	ensureCss: function() {
		var id = 'luci-app-taskmanager-css';
		if (!document.getElementById(id)) {
			var link = E('link', {
				id: id,
				rel: 'stylesheet',
				href: L.resource('view/taskmanager/taskmanager.css') + '?v=1.5.2'
			});
			document.head.appendChild(link);
		}
	},

	initState: function() {
		var prefs = loadPrefs();
		var savedTheme = (prefs.theme === 'light' || prefs.theme === 'dark' || prefs.theme === 'auto') ? prefs.theme : 'auto';
		var savedInterval = (prefs.intervalSec === 0.5 || prefs.intervalSec === 1 || prefs.intervalSec === 2) ? prefs.intervalSec : 1;
		var savedCpuView = (prefs.cpuViewMode === 'cores') ? 'cores' : 'overall';
		var savedKernel = (typeof prefs.showKernel === 'boolean') ? prefs.showKernel : true;

		this.state = {
			resource: 'cpu',            // 'cpu' | 'processes' | 'memory' | 'net:<iface>'
			cpuViewMode: savedCpuView,  // 'overall' | 'cores'
			showKernel: savedKernel,
			intervalSec: savedInterval, // 0.5 | 1 | 2 | 0 (paused)
			theme: savedTheme,          // 'auto' | 'light' | 'dark'
			tickCount: 0,
			hoverIndex: -1,

			prevStats: null,
			latestStats: null,
			latestCpuDelta: { total: 0, user: 0, kernel: 0, sys: 0, iowait: 0, irq: 0 },
			latestCoreDeltas: [],
			latestClusters: { clusters: [], isHetero: false, coreFreqMap: {}, coreRoleMap: {} },
			latestRates: { intr: 0, ctxt: 0 },

			cpuHistory: [],             // [{ total, kernel, user, iowait, irq }]
			coreHistories: [],          // [ [ { total, kernel } ], ... ]
			memHistory: [],             // [ pct ]
			netHistories: {},           // { iface: { rx: [], tx: [], curRxBps, curTxBps, meta } }
			netOrder: [],

			// Processes tab state
			prevProcsMap: {},
			prevProcTotalTicks: 0,
			procList: [],
			procMeta: { total: 0, threads: 0, memTotalKb: 0 },
			procSearch: '',
			showKernelThreads: false,
			sortBy: 'cpu',              // 'name' | 'pid' | 'user' | 'state' | 'cpu' | 'mem' | 'threads'
			sortDesc: true,
			selectedPid: null
		};
		this._pollFn = null;
		this._fastTimer = null;
		this._pollingBusy = false;
		this._sidebarSubEls = {};
		this._sidebarCanvasEls = {};
	},

	load: function() {
		this.ensureCss();
		this.initState();
		return callStats().catch(function(err) {
			return { _error: err ? (err.message || String(err)) : 'RPC failed' };
		});
	},

	ingestStats: function(data) {
		if (!data || data._error || !data.cpu || !data.cpu.total)
			return;

		var st = this.state;
		var prev = st.prevStats;
		var dtSec = 1;
		if (prev && prev.timestamp_ms && data.timestamp_ms > prev.timestamp_ms) {
			dtSec = (data.timestamp_ms - prev.timestamp_ms) / 1000;
		}
		if (dtSec <= 0.05) dtSec = 0.5;

		// CPU overall
		var cpuDelta = prev ? computeCpuDelta(prev.cpu.total, data.cpu.total)
			: { total: 0, user: 0, kernel: 0, sys: 0, iowait: 0, irq: 0 };
		st.latestCpuDelta = cpuDelta;

		// Per-core CPU
		var cores = data.cpu.cores || [];
		var prevCores = (prev && prev.cpu && prev.cpu.cores) ? prev.cpu.cores : [];
		var coreDeltas = [];
		while (st.coreHistories.length < cores.length)
			st.coreHistories.push([]);

		for (var i = 0; i < cores.length; i++) {
			var cd = prevCores[i] ? computeCpuDelta(prevCores[i], cores[i])
				: { total: 0, user: 0, kernel: 0, sys: 0, iowait: 0, irq: 0 };
			coreDeltas.push(cd);
			if (prev) {
				st.coreHistories[i].push(cd);
				if (st.coreHistories[i].length > HISTORY_LEN)
					st.coreHistories[i].shift();
			}
		}
		st.latestCoreDeltas = coreDeltas;

		// Cluster time-weighted frequencies (big.LITTLE aware)
		var prevClusters = (prev && prev.cpu_info) ? prev.cpu_info.clusters : null;
		var curClusters = (data.cpu_info) ? data.cpu_info.clusters : null;
		st.latestClusters = computeClusterTelemetry(prevClusters, curClusters);

		if (prev) {
			st.tickCount++;
			st.cpuHistory.push(cpuDelta);
			if (st.cpuHistory.length > HISTORY_LEN)
				st.cpuHistory.shift();

			st.latestRates.intr = Math.max(0, (data.intr - prev.intr) / dtSec);
			st.latestRates.ctxt = Math.max(0, (data.ctxt - prev.ctxt) / dtSec);
		}

		// Memory
		var mem = data.memory || {};
		var memUsedKb = Math.max(0, (mem.total_kb || 0) - (mem.available_kb || 0));
		var memPct = mem.total_kb > 0 ? clamp((memUsedKb / mem.total_kb) * 100, 0, 100) : 0;
		st.memHistory.push(memPct);
		if (st.memHistory.length > HISTORY_LEN)
			st.memHistory.shift();

		// Network
		var prevNetMap = {};
		if (prev && prev.network) {
			for (var p = 0; p < prev.network.length; p++)
				prevNetMap[prev.network[p].name] = prev.network[p];
		}

		var netList = data.network || [];
		var newOrder = [];
		for (var n = 0; n < netList.length; n++) {
			var iface = netList[n];
			newOrder.push(iface.name);
			if (!st.netHistories[iface.name]) {
				st.netHistories[iface.name] = {
					rx: [],
					tx: [],
					curRxBps: 0,
					curTxBps: 0,
					meta: iface
				};
			}
			var nh = st.netHistories[iface.name];
			nh.meta = iface;
			var pn = prevNetMap[iface.name];
			if (pn) {
				var rxBps = Math.max(0, (iface.rx_bytes - pn.rx_bytes) * 8 / dtSec);
				var txBps = Math.max(0, (iface.tx_bytes - pn.tx_bytes) * 8 / dtSec);
				nh.curRxBps = rxBps;
				nh.curTxBps = txBps;
				nh.rx.push(rxBps);
				nh.tx.push(txBps);
				if (nh.rx.length > HISTORY_LEN) nh.rx.shift();
				if (nh.tx.length > HISTORY_LEN) nh.tx.shift();
			}
		}

		// Sort interfaces: up & higher traffic first
		newOrder.sort(function(a, b) {
			var ma = st.netHistories[a].meta;
			var mb = st.netHistories[b].meta;
			var ua = (ma.operstate === 'up') ? 1 : 0;
			var ub = (mb.operstate === 'up') ? 1 : 0;
			if (ua !== ub) return ub - ua;
			return (mb.rx_bytes + mb.tx_bytes) - (ma.rx_bytes + ma.tx_bytes);
		});
		st.netOrder = newOrder;

		st.prevStats = data;
		st.latestStats = data;
	},

	ingestProcesses: function(data) {
		if (!data || !Array.isArray(data.processes))
			return;
		var st = this.state;
		var dTotal = (st.prevProcTotalTicks > 0)
			? Math.max(0, data.total_cpu_ticks - st.prevProcTotalTicks)
			: 0;
		var memTotalKb = data.mem_total_kb || 1;

		var nextMap = {};
		var list = [];
		for (var i = 0; i < data.processes.length; i++) {
			var p = data.processes[i];
			var curTicks = (p.utime || 0) + (p.stime || 0);
			nextMap[p.pid] = curTicks;

			var cpuPct = 0;
			if (dTotal > 0 && st.prevProcsMap[p.pid] != null) {
				var dProc = Math.max(0, curTicks - st.prevProcsMap[p.pid]);
				cpuPct = clamp((dProc / dTotal) * 100, 0, 100);
			}
			var memPct = clamp(((p.rss_kb || 0) / memTotalKb) * 100, 0, 100);

			list.push({
				pid: p.pid,
				ppid: p.ppid,
				name: p.name,
				cmdline: p.cmdline,
				user: p.user,
				state: p.state,
				threads: p.threads,
				rss_kb: p.rss_kb || 0,
				cpu_pct: cpuPct,
				mem_pct: memPct,
				cpu_last: p.cpu_last,
				is_kernel: !!p.is_kernel
			});
		}

		st.prevProcsMap = nextMap;
		st.prevProcTotalTicks = data.total_cpu_ticks;
		st.procList = list;
		st.procMeta = {
			total: data.procs_total || list.length,
			threads: data.threads_total || 0,
			memTotalKb: memTotalKb
		};
	},

	drawSeriesCanvas: function(canvas, opts) {
		if (!canvas) return;
		var rect = canvas.getBoundingClientRect();
		var w = rect.width;
		var h = rect.height;
		if (w <= 2 || h <= 2) return;

		var dpr = window.devicePixelRatio || 1;
		var pw = Math.round(w * dpr);
		var ph = Math.round(h * dpr);
		if (canvas.width !== pw || canvas.height !== ph) {
			canvas.width = pw;
			canvas.height = ph;
		}

		var ctx = canvas.getContext('2d');
		ctx.save();
		ctx.scale(dpr, dpr);
		ctx.clearRect(0, 0, w, h);

		var root = this._root;
		var strokeColor = opts.strokeColor || getCssVar(root, '--tm-cpu', '#117dbb');
		var fillColor = opts.fillColor || getCssVar(root, '--tm-cpu-fill', 'rgba(17,125,187,0.16)');
		var kernelColor = opts.kernelColor || getCssVar(root, '--tm-cpu-kernel', 'rgba(17,125,187,0.36)');
		var gridColor = opts.gridColor || getCssVar(root, '--tm-cpu-grid', 'rgba(17,125,187,0.20)');
		var maxVal = opts.maxVal || 100;
		var mini = !!opts.mini;

		// Draw Win11 scrolling grid
		var vCols = mini ? 6 : 10;
		var hRows = mini ? 4 : 10;
		var stepX = w / vCols;
		var stepY = h / hRows;
		var shift = ((this.state.tickCount % 6) / 6) * stepX;

		ctx.beginPath();
		ctx.strokeStyle = gridColor;
		ctx.lineWidth = 1;
		for (var c = 0; c <= vCols + 1; c++) {
			var gx = Math.floor(c * stepX - shift) + 0.5;
			if (gx > 0 && gx < w) {
				ctx.moveTo(gx, 0);
				ctx.lineTo(gx, h);
			}
		}
		for (var r = 1; r < hRows; r++) {
			var gy = Math.floor(r * stepY) + 0.5;
			ctx.moveTo(0, gy);
			ctx.lineTo(w, gy);
		}
		ctx.stroke();

		var primary = opts.primary || [];
		var len = primary.length;
		if (len > 0) {
			var xStep = w / (HISTORY_LEN - 1);
			var startIdx = HISTORY_LEN - len;
			var toX = function(idx) { return (startIdx + idx) * xStep; };
			var toY = function(val) {
				var ratio = clamp(val / maxVal, 0, 1);
				return h - ratio * (h - 2) - 1;
			};

			// Primary area fill
			ctx.beginPath();
			ctx.moveTo(toX(0), h);
			for (var i = 0; i < len; i++)
				ctx.lineTo(toX(i), toY(primary[i]));
			ctx.lineTo(toX(len - 1), h);
			ctx.closePath();
			ctx.fillStyle = fillColor;
			ctx.fill();

			// Optional kernel-times inner fill (Win11 style!)
			if (opts.kernel && opts.kernel.length === len) {
				ctx.beginPath();
				ctx.moveTo(toX(0), h);
				for (var k = 0; k < len; k++)
					ctx.lineTo(toX(k), toY(opts.kernel[k]));
				ctx.lineTo(toX(len - 1), h);
				ctx.closePath();
				ctx.fillStyle = kernelColor;
				ctx.fill();

				if (!mini) {
					ctx.beginPath();
					for (var k2 = 0; k2 < len; k2++) {
						var kx = toX(k2), ky = toY(opts.kernel[k2]);
						if (k2 === 0) ctx.moveTo(kx, ky);
						else ctx.lineTo(kx, ky);
					}
					ctx.strokeStyle = strokeColor;
					ctx.lineWidth = 1;
					ctx.setLineDash([ 3, 2 ]);
					ctx.stroke();
					ctx.setLineDash([]);
				}
			}

			// Primary stroke line
			ctx.beginPath();
			for (var j = 0; j < len; j++) {
				var px = toX(j), py = toY(primary[j]);
				if (j === 0) ctx.moveTo(px, py);
				else ctx.lineTo(px, py);
			}
			ctx.strokeStyle = strokeColor;
			ctx.lineWidth = mini ? 1.3 : 1.85;
			ctx.lineJoin = 'round';
			ctx.stroke();

			// Optional dashed secondary series (Network Send)
			if (opts.secondary && opts.secondary.length === len) {
				ctx.beginPath();
				for (var s = 0; s < len; s++) {
					var sx = toX(s), sy = toY(opts.secondary[s]);
					if (s === 0) ctx.moveTo(sx, sy);
					else ctx.lineTo(sx, sy);
				}
				ctx.strokeStyle = strokeColor;
				ctx.lineWidth = mini ? 1.1 : 1.65;
				ctx.setLineDash(mini ? [ 2, 2 ] : [ 5, 3 ]);
				ctx.stroke();
				ctx.setLineDash([]);
			}

			// Hover crosshair on main chart
			if (!mini && opts.hoverIndex != null && opts.hoverIndex >= 0 && opts.hoverIndex < len) {
				var hx = Math.floor(toX(opts.hoverIndex)) + 0.5;
				var hy = toY(primary[opts.hoverIndex]);
				ctx.beginPath();
				ctx.moveTo(hx, 0);
				ctx.lineTo(hx, h);
				ctx.strokeStyle = strokeColor;
				ctx.lineWidth = 1;
				ctx.setLineDash([ 3, 3 ]);
				ctx.stroke();
				ctx.setLineDash([]);

				ctx.beginPath();
				ctx.arc(hx, hy, 3.8, 0, Math.PI * 2);
				ctx.fillStyle = strokeColor;
				ctx.fill();
				ctx.strokeStyle = '#ffffff';
				ctx.lineWidth = 1.5;
				ctx.stroke();
			}
		}

		ctx.restore();
	},

	getEffectiveOverallFreqKhz: function() {
		var st = this.state;
		var ci = (st.latestStats && st.latestStats.cpu_info) ? st.latestStats.cpu_info : {};
		var ct = st.latestClusters;
		if (ct && ct.clusters && ct.clusters.length > 0) {
			var sum = 0;
			var cnt = 0;
			for (var i = 0; i < ct.clusters.length; i++) {
				var c = ct.clusters[i];
				var w = (c.cpus && c.cpus.length > 0) ? c.cpus.length : 1;
				if (c.eff_khz > 0) {
					sum += c.eff_khz * w;
					cnt += w;
				}
			}
			if (cnt > 0)
				return Math.round(sum / cnt);
		}
		return ci.freq_cur_khz || 0;
	},

	formatCpuSidebarSub: function() {
		var st = this.state;
		var pct = Math.round(st.latestCpuDelta.total) + '%';
		return pct + '  ' + formatFreq(this.getEffectiveOverallFreqKhz());
	},

	buildSidebar: function() {
		var self = this;
		var st = this.state;
		var sidebar = this._sidebarEl;
		if (!sidebar) return;

		var cards = [];
		var data = st.latestStats || {};
		var ci = data.cpu_info || {};
		var mem = data.memory || {};
		var memUsedKb = Math.max(0, (mem.total_kb || 0) - (mem.available_kb || 0));
		var memPct = mem.total_kb > 0 ? Math.round((memUsedKb / mem.total_kb) * 100) : 0;

		this._sidebarSubEls = {};
		this._sidebarCanvasEls = {};

		var makeCard = function(key, cls, title, subText, iconEl) {
			var visual;
			if (iconEl) {
				visual = E('div', { 'class': 'tm-mini-canvas-wrap ' + cls + ' tm-mini-icon' }, [ iconEl ]);
			} else {
				var canvas = E('canvas', { 'class': 'tm-mini-canvas', 'data-key': key });
				self._sidebarCanvasEls[key] = canvas;
				visual = E('div', { 'class': 'tm-mini-canvas-wrap ' + cls }, [ canvas ]);
			}
			var subEl = E('div', { 'class': 'tm-res-sub' }, subText);
			self._sidebarSubEls[key] = subEl;
			var btn = E('button', {
				'type': 'button',
				'class': 'tm-res-card' + (st.resource === key ? ' active' : ''),
				'data-key': key,
				'click': function() {
					self.selectResource(key);
				}
			}, [
				visual,
				E('div', { 'class': 'tm-res-meta' }, [
					E('div', { 'class': 'tm-res-name' }, title),
					subEl
				])
			]);
			return btn;
		};

		cards.push(makeCard(
			'cpu', 'cpu', 'CPU',
			this.formatCpuSidebarSub()
		));
		cards.push(makeCard(
			'processes', 'proc', _('Processes'),
			(data.procs_total || 0) + ' · ' + (data.threads_total || 0) + 'T',
			svgEl([ 'M4 6h16', 'M4 12h16', 'M4 18h10' ])
		));
		cards.push(makeCard(
			'memory', 'mem', _('Memory'),
			formatBytesKB(memUsedKb) + ' / ' + formatBytesKB(mem.total_kb) + ' (' + memPct + '%)'
		));

		for (var i = 0; i < st.netOrder.length; i++) {
			var ifname = st.netOrder[i];
			var nh = st.netHistories[ifname];
			cards.push(makeCard(
				'net:' + ifname, 'net', ifname,
				'S: ' + formatBitrate(nh.curTxBps) + '  R: ' + formatBitrate(nh.curRxBps)
			));
		}

		dom.content(sidebar, cards);
		this._sidebarIfacesKey = st.netOrder.join(',');
	},

	selectResource: function(key) {
		var st = this.state;
		st.resource = key;
		st.hoverIndex = -1;
		this.updateSidebarActive();

		var isProc = (key === 'processes');
		if (this._detailEl)
			this._detailEl.style.display = isProc ? 'none' : 'flex';
		if (this._procViewEl)
			this._procViewEl.style.display = isProc ? 'flex' : 'none';

		if (isProc) {
			this.renderProcessesTable();
			this.pollNow();
		} else {
			this.renderDetailPanel();
		}
	},

	updateSidebarActive: function() {
		if (!this._sidebarEl) return;
		var st = this.state;
		var items = this._sidebarEl.querySelectorAll('.tm-res-card');
		for (var i = 0; i < items.length; i++) {
			var key = items[i].getAttribute('data-key') || '';
			items[i].classList.toggle('active', key === st.resource);
		}
	},

	updateSidebarData: function() {
		if (!this._sidebarEl) return;
		var st = this.state;
		if (this._sidebarIfacesKey !== st.netOrder.join(','))
			this.buildSidebar();

		var data = st.latestStats || {};
		var ci = data.cpu_info || {};
		var mem = data.memory || {};
		var memUsedKb = Math.max(0, (mem.total_kb || 0) - (mem.available_kb || 0));
		var memPct = mem.total_kb > 0 ? Math.round((memUsedKb / mem.total_kb) * 100) : 0;

		var setSub = function(key, text) {
			var el = this._sidebarSubEls[key];
			if (el) el.textContent = text;
		}.bind(this);

		setSub('cpu', this.formatCpuSidebarSub());
		setSub('processes', (data.procs_total || 0) + ' · ' + (data.threads_total || 0) + 'T');
		setSub('memory', formatBytesKB(memUsedKb) + ' / ' + formatBytesKB(mem.total_kb) + ' (' + memPct + '%)');

		var root = this._root;
		var cpuCanvas = this._sidebarCanvasEls['cpu'];
		if (cpuCanvas) {
			this.drawSeriesCanvas(cpuCanvas, {
				mini: true,
				primary: st.cpuHistory.map(function(x) { return x.total; }),
				kernel: st.showKernel ? st.cpuHistory.map(function(x) { return x.kernel; }) : null,
				strokeColor: getCssVar(root, '--tm-cpu', '#117dbb'),
				fillColor: getCssVar(root, '--tm-cpu-fill', 'rgba(17,125,187,0.16)'),
				kernelColor: getCssVar(root, '--tm-cpu-kernel', 'rgba(17,125,187,0.36)'),
				gridColor: getCssVar(root, '--tm-cpu-grid', 'rgba(17,125,187,0.20)')
			});
		}

		var memCanvas = this._sidebarCanvasEls['memory'];
		if (memCanvas) {
			this.drawSeriesCanvas(memCanvas, {
				mini: true,
				primary: st.memHistory,
				strokeColor: getCssVar(root, '--tm-mem', '#8b12ae'),
				fillColor: getCssVar(root, '--tm-mem-fill', 'rgba(139,18,174,0.16)'),
				gridColor: getCssVar(root, '--tm-mem-grid', 'rgba(139,18,174,0.20)')
			});
		}

		for (var i = 0; i < st.netOrder.length; i++) {
			var ifname = st.netOrder[i];
			var nh = st.netHistories[ifname];
			setSub('net:' + ifname, 'S: ' + formatBitrate(nh.curTxBps) + '  R: ' + formatBitrate(nh.curRxBps));
			var nc = this._sidebarCanvasEls['net:' + ifname];
			if (nc) {
				var peak = 100e3;
				for (var j = 0; j < nh.rx.length; j++) {
					if (nh.rx[j] > peak) peak = nh.rx[j];
					if (nh.tx[j] > peak) peak = nh.tx[j];
				}
				this.drawSeriesCanvas(nc, {
					mini: true,
					maxVal: niceNetMax(peak),
					primary: nh.rx,
					secondary: nh.tx,
					strokeColor: getCssVar(root, '--tm-net', '#107c10'),
					fillColor: getCssVar(root, '--tm-net-fill', 'rgba(16,124,16,0.15)'),
					gridColor: getCssVar(root, '--tm-net-grid', 'rgba(16,124,16,0.20)')
				});
			}
		}
	},

	attachChartHover: function(boxEl, canvasEl, tooltipEl, getHoverHtml) {
		var self = this;
		var showAt = function(clientX, clientY) {
			var rect = canvasEl.getBoundingClientRect();
			var x = clientX - rect.left;
			var historyLen = self.getActiveHistoryLen();
			if (historyLen <= 0 || rect.width <= 0) {
				tooltipEl.style.display = 'none';
				return;
			}
			var slot = Math.round((x / rect.width) * (HISTORY_LEN - 1));
			var startIdx = HISTORY_LEN - historyLen;
			var idx = slot - startIdx;
			if (idx < 0 || idx >= historyLen) {
				self.state.hoverIndex = -1;
				tooltipEl.style.display = 'none';
				self.paintDetailCharts();
				return;
			}
			self.state.hoverIndex = idx;
			tooltipEl.innerHTML = getHoverHtml(idx, historyLen);
			tooltipEl.style.display = 'block';
			var tx = Math.min(rect.width - tooltipEl.offsetWidth - 8, Math.max(8, x + 12));
			var ty = Math.max(8, clientY - rect.top - tooltipEl.offsetHeight - 8);
			tooltipEl.style.left = tx + 'px';
			tooltipEl.style.top = ty + 'px';
			self.paintDetailCharts();
		};
		var hide = function() {
			self.state.hoverIndex = -1;
			tooltipEl.style.display = 'none';
			self.paintDetailCharts();
		};

		boxEl.addEventListener('mousemove', function(ev) {
			showAt(ev.clientX, ev.clientY);
		});
		boxEl.addEventListener('mouseleave', hide);
		boxEl.addEventListener('touchstart', function(ev) {
			if (ev.touches && ev.touches.length > 0)
				showAt(ev.touches[0].clientX, ev.touches[0].clientY);
		}, { passive: true });
		boxEl.addEventListener('touchmove', function(ev) {
			if (ev.touches && ev.touches.length > 0)
				showAt(ev.touches[0].clientX, ev.touches[0].clientY);
		}, { passive: true });
		boxEl.addEventListener('touchend', hide);
	},

	getActiveHistoryLen: function() {
		var st = this.state;
		if (st.resource === 'cpu') return st.cpuHistory.length;
		if (st.resource === 'memory') return st.memHistory.length;
		if (st.resource.indexOf('net:') === 0) {
			var nh = st.netHistories[st.resource.slice(4)];
			return nh ? nh.rx.length : 0;
		}
		return 0;
	},

	renderDetailPanel: function() {
		var self = this;
		var st = this.state;
		var detail = this._detailEl;
		if (!detail) return;

		var data = st.latestStats || {};
		var ci = data.cpu_info || {};

		if (st.resource === 'cpu') {
			var subtitle = ci.model || 'CPU';
			if (ci.board && subtitle.toLowerCase().indexOf(ci.board.toLowerCase()) < 0)
				subtitle += ' · ' + ci.board;

			var overallBtn = E('button', {
				'type': 'button',
				'class': 'tm-seg-btn' + (st.cpuViewMode === 'overall' ? ' active' : ''),
				'click': function() {
					st.cpuViewMode = 'overall';
					savePrefs({ cpuViewMode: 'overall' });
					self.renderDetailPanel();
				}
			}, _('Overall utilization'));

			var coresBtn = E('button', {
				'type': 'button',
				'class': 'tm-seg-btn' + (st.cpuViewMode === 'cores' ? ' active' : ''),
				'click': function() {
					st.cpuViewMode = 'cores';
					savePrefs({ cpuViewMode: 'cores' });
					self.renderDetailPanel();
				}
			}, _('Logical processors') + ' (' + (ci.cores || 1) + ')');

			var kernelChk = E('input', {
				'type': 'checkbox',
				'checked': st.showKernel ? 'checked' : null,
				'change': function(ev) {
					st.showKernel = !!ev.target.checked;
					savePrefs({ showKernel: st.showKernel });
					self.paintDetailCharts();
					self.updateSidebarData();
				}
			});

			var chartBody;
			this._mainCanvas = null;
			this._coreCanvases = [];

			if (st.cpuViewMode === 'overall') {
				var mainCanvas = E('canvas', { 'class': 'tm-main-canvas' });
				var tooltip = E('div', { 'class': 'tm-chart-tooltip' });
				var box = E('div', { 'class': 'tm-main-canvas-box' }, [ mainCanvas, tooltip ]);
				this._mainCanvas = mainCanvas;

				this.attachChartHover(box, mainCanvas, tooltip, function(idx, totalLen) {
					var pt = st.cpuHistory[idx];
					var secsAgo = Math.round((totalLen - 1 - idx) * (st.intervalSec || 1));
					return '<strong>' + (secsAgo === 0 ? _('Now') : '-' + secsAgo + 's') + '</strong><br>'
						+ _('Total') + ': <b>' + pt.total.toFixed(1) + '%</b><br>'
						+ _('User') + ': ' + pt.user.toFixed(1) + '% · '
						+ _('Kernel') + ': ' + pt.kernel.toFixed(1) + '%<br>'
						+ _('I/O Wait') + ': ' + pt.iowait.toFixed(1) + '% · '
						+ _('IRQ') + ': ' + pt.irq.toFixed(1) + '%';
				});

				chartBody = E('div', { 'class': 'tm-chart-section' }, [
					E('div', { 'class': 'tm-chart-caption-row' }, [
						E('span', {}, _('% Utilization')),
						E('span', {}, '100%')
					]),
					box,
					E('div', { 'class': 'tm-chart-caption-row' }, [
						E('span', { 'id': 'tm-cpu-window-lbl' }, this.getWindowLabel()),
						E('span', {}, '0')
					])
				]);
			} else {
				var tiles = [];
				var coreCount = ci.cores || 1;
				var ct = st.latestClusters || { isHetero: false, coreRoleMap: {} };
				var gridCls = 'tm-cores-grid';
				if (coreCount === 6) gridCls += ' tm-cores-3';
				else if (coreCount === 4) gridCls += ' tm-cores-2';
				else if (coreCount === 8) gridCls += ' tm-cores-4';

				for (var c = 0; c < coreCount; c++) {
					var cc = E('canvas', { 'class': 'tm-main-canvas' });
					this._coreCanvases.push(cc);
					var role = ct.coreRoleMap ? ct.coreRoleMap[c] : null;
					var leftChildren = [ E('strong', {}, 'CPU ' + c) ];
					if (ct.isHetero && (role === 'big' || role === 'little' || role === 'mid')) {
						leftChildren.push(E('span', { 'class': 'tm-core-role ' + role }, clusterRoleText(role)));
					}
					tiles.push(E('div', { 'class': 'tm-core-tile' }, [
						E('div', { 'class': 'tm-core-tile-head' }, [
							E('span', { 'class': 'tm-core-title-group' }, leftChildren),
							E('span', { 'id': 'tm-core-lbl-' + c }, '0%')
						]),
						E('div', { 'class': 'tm-core-canvas-box' }, [ cc ])
					]));
				}
				chartBody = E('div', { 'class': 'tm-chart-section' }, [
					E('div', { 'class': 'tm-chart-caption-row' }, [
						E('span', {}, _('% Utilization per logical processor')),
						E('span', { 'id': 'tm-cpu-window-lbl' }, this.getWindowLabel())
					]),
					E('div', { 'class': gridCls }, tiles)
				]);
			}

			var breakdown = E('div', { 'style': 'margin-top: 8px;' }, [
				E('div', { 'class': 'tm-chart-caption-row' }, [
					E('span', {}, _('CPU Time Breakdown')),
					E('span', { 'id': 'tm-bd-text' }, '--')
				]),
				E('div', { 'class': 'tm-breakdown-bar' }, [
					E('div', { 'class': 'tm-bd-user', 'id': 'tm-bd-user', 'style': 'width:0%' }),
					E('div', { 'class': 'tm-bd-sys', 'id': 'tm-bd-sys', 'style': 'width:0%' }),
					E('div', { 'class': 'tm-bd-iowait', 'id': 'tm-bd-iowait', 'style': 'width:0%' }),
					E('div', { 'class': 'tm-bd-irq', 'id': 'tm-bd-irq', 'style': 'width:0%' })
				]),
				E('div', { 'class': 'tm-mem-legend' }, [
					E('span', {}, [ E('span', { 'class': 'tm-legend-dot', 'style': 'background:var(--tm-cpu)' }), _('User') ]),
					E('span', {}, [ E('span', { 'class': 'tm-legend-dot', 'style': 'background:#0b4f78' }), _('Kernel') ]),
					E('span', {}, [ E('span', { 'class': 'tm-legend-dot', 'style': 'background:#e38f00' }), _('I/O Wait') ]),
					E('span', {}, [ E('span', { 'class': 'tm-legend-dot', 'style': 'background:#c42b1c' }), _('IRQ') ])
				])
			]);

			dom.content(detail, [
				E('div', { 'class': 'tm-detail-header' }, [
					E('div', { 'class': 'tm-detail-title' }, 'CPU'),
					E('div', { 'class': 'tm-detail-subtitle' }, subtitle)
				]),
				E('div', { 'class': 'tm-toolbar' }, [
					E('div', { 'class': 'tm-seg-group' }, [ overallBtn, coresBtn ]),
					E('label', { 'class': 'tm-check-label' }, [ kernelChk, _('Show kernel times') ])
				]),
				chartBody,
				E('div', { 'class': 'tm-metrics-split' }, [
					E('div', { 'class': 'tm-kpi-grid' }, [
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Utilization')),
							E('span', { 'class': 'tm-kpi-value', 'id': 'tm-kpi-util' }, '0%')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Speed')),
							E('span', { 'class': 'tm-kpi-value', 'id': 'tm-kpi-speed' }, '--')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Temperature')),
							E('span', { 'class': 'tm-kpi-value', 'id': 'tm-kpi-temp' }, '--')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Processes')),
							E('span', { 'class': 'tm-kpi-value', 'id': 'tm-kpi-procs' }, '--')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Threads')),
							E('span', { 'class': 'tm-kpi-value', 'id': 'tm-kpi-threads' }, '--')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Load Average')),
							E('span', { 'class': 'tm-kpi-value sm', 'id': 'tm-kpi-load' }, '--')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Up time')),
							E('span', { 'class': 'tm-kpi-value sm', 'id': 'tm-kpi-uptime' }, '--')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Interrupts')),
							E('span', { 'class': 'tm-kpi-value sm', 'id': 'tm-kpi-intr' }, '--')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Context switches')),
							E('span', { 'class': 'tm-kpi-value sm', 'id': 'tm-kpi-ctxt' }, '--')
						])
					]),
					E('div', { 'class': 'tm-specs-table' }, (function() {
						var specRows = [];
						var ctSpec = st.latestClusters;
						if (ctSpec && ctSpec.isHetero && ctSpec.clusters.length > 1) {
							for (var sc = 0; sc < ctSpec.clusters.length; sc++) {
								var cl = ctSpec.clusters[sc];
								var rng = formatCpuRange(cl.cpus);
								var keyTxt = clusterRoleText(cl.role) + (rng ? (' (CPU ' + rng + '):') : ':');
								specRows.push(E('div', { 'class': 'tm-spec-row' }, [
									E('span', { 'class': 'tm-spec-key' }, keyTxt),
									E('span', { 'class': 'tm-spec-val', 'id': 'tm-cluster-spec-' + cl.id }, '--')
								]));
							}
						} else {
							specRows.push(E('div', { 'class': 'tm-spec-row' }, [
								E('span', { 'class': 'tm-spec-key' }, _('Max speed:')),
								E('span', { 'class': 'tm-spec-val', 'id': 'tm-spec-max' }, formatFreq(ci.freq_max_khz))
							]));
						}
						specRows.push(
							E('div', { 'class': 'tm-spec-row' }, [
								E('span', { 'class': 'tm-spec-key' }, _('Logical processors:')),
								E('span', { 'class': 'tm-spec-val' }, String(ci.cores || 1))
							]),
							E('div', { 'class': 'tm-spec-row' }, [
								E('span', { 'class': 'tm-spec-key' }, _('Architecture:')),
								E('span', { 'class': 'tm-spec-val' }, ci.arch || '--')
							]),
							E('div', { 'class': 'tm-spec-row' }, [
								E('span', { 'class': 'tm-spec-key' }, _('Kernel:')),
								E('span', { 'class': 'tm-spec-val' }, ci.kernel || '--')
							]),
							E('div', { 'class': 'tm-spec-row' }, [
								E('span', { 'class': 'tm-spec-key' }, _('Running / Blocked:')),
								E('span', { 'class': 'tm-spec-val', 'id': 'tm-spec-runq' }, '--')
							]),
							breakdown
						);
						return specRows;
					})())
				])
			]);
		} else if (st.resource === 'memory') {
			var mem = data.memory || {};
			var memCanvas = E('canvas', { 'class': 'tm-main-canvas' });
			var memTip = E('div', { 'class': 'tm-chart-tooltip' });
			var memBox = E('div', { 'class': 'tm-main-canvas-box mem' }, [ memCanvas, memTip ]);
			this._mainCanvas = memCanvas;
			this._coreCanvases = [];

			this.attachChartHover(memBox, memCanvas, memTip, function(idx, totalLen) {
				var pct = st.memHistory[idx] || 0;
				var secsAgo = Math.round((totalLen - 1 - idx) * (st.intervalSec || 1));
				var usedKb = (mem.total_kb || 0) * (pct / 100);
				return '<strong>' + (secsAgo === 0 ? _('Now') : '-' + secsAgo + 's') + '</strong><br>'
					+ _('In use') + ': <b>' + formatBytesKB(usedKb) + ' (' + pct.toFixed(1) + '%)</b>';
			});

			dom.content(detail, [
				E('div', { 'class': 'tm-detail-header' }, [
					E('div', { 'class': 'tm-detail-title' }, _('Memory')),
					E('div', { 'class': 'tm-detail-subtitle', 'id': 'tm-mem-total-hdr' }, formatBytesKB(mem.total_kb))
				]),
				E('div', { 'class': 'tm-chart-section' }, [
					E('div', { 'class': 'tm-chart-caption-row' }, [
						E('span', {}, _('Memory usage')),
						E('span', { 'id': 'tm-mem-cap-max' }, formatBytesKB(mem.total_kb))
					]),
					memBox,
					E('div', { 'class': 'tm-chart-caption-row' }, [
						E('span', { 'id': 'tm-mem-window-lbl' }, this.getWindowLabel()),
						E('span', {}, '0')
					])
				]),
				E('div', { 'class': 'tm-mem-comp-wrap' }, [
					E('div', { 'class': 'tm-chart-caption-row' }, [
						E('span', {}, _('Memory composition')),
						E('span', { 'id': 'tm-mem-comp-pct' }, '')
					]),
					E('div', { 'class': 'tm-mem-comp-bar' }, [
						E('div', { 'class': 'tm-mem-seg-used', 'id': 'tm-seg-used', 'style': 'width:0%' }),
						E('div', { 'class': 'tm-mem-seg-buf', 'id': 'tm-seg-buf', 'style': 'width:0%' }),
						E('div', { 'class': 'tm-mem-seg-cache', 'id': 'tm-seg-cache', 'style': 'width:0%' })
					]),
					E('div', { 'class': 'tm-mem-legend' }, [
						E('span', {}, [ E('span', { 'class': 'tm-legend-dot', 'style': 'background:var(--tm-mem);opacity:0.85' }), _('In use') ]),
						E('span', {}, [ E('span', { 'class': 'tm-legend-dot', 'style': 'background:var(--tm-mem);opacity:0.48' }), _('Buffers') ]),
						E('span', {}, [ E('span', { 'class': 'tm-legend-dot', 'style': 'background:var(--tm-mem);opacity:0.25' }), _('Cached') ]),
						E('span', {}, [ E('span', { 'class': 'tm-legend-dot', 'style': 'background:var(--tm-bg);border:1px solid var(--tm-border-strong)' }), _('Free') ])
					])
				]),
				E('div', { 'class': 'tm-metrics-split' }, [
					E('div', { 'class': 'tm-kpi-grid' }, [
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('In use')),
							E('span', { 'class': 'tm-kpi-value', 'id': 'tm-mem-used' }, '--')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Available')),
							E('span', { 'class': 'tm-kpi-value', 'id': 'tm-mem-avail' }, '--')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Cached')),
							E('span', { 'class': 'tm-kpi-value', 'id': 'tm-mem-cached' }, '--')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Buffers')),
							E('span', { 'class': 'tm-kpi-value sm', 'id': 'tm-mem-buffers' }, '--')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Shared')),
							E('span', { 'class': 'tm-kpi-value sm', 'id': 'tm-mem-shmem' }, '--')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Swap used')),
							E('span', { 'class': 'tm-kpi-value sm', 'id': 'tm-mem-swap' }, '--')
						])
					]),
					E('div', { 'class': 'tm-specs-table' }, [
						E('div', { 'class': 'tm-spec-row' }, [
							E('span', { 'class': 'tm-spec-key' }, _('Total RAM:')),
							E('span', { 'class': 'tm-spec-val', 'id': 'tm-mem-spec-total' }, '--')
						]),
						E('div', { 'class': 'tm-spec-row' }, [
							E('span', { 'class': 'tm-spec-key' }, _('Free (raw):')),
							E('span', { 'class': 'tm-spec-val', 'id': 'tm-mem-spec-free' }, '--')
						]),
						E('div', { 'class': 'tm-spec-row' }, [
							E('span', { 'class': 'tm-spec-key' }, _('Slab reclaimable:')),
							E('span', { 'class': 'tm-spec-val', 'id': 'tm-mem-spec-slab' }, '--')
						]),
						E('div', { 'class': 'tm-spec-row' }, [
							E('span', { 'class': 'tm-spec-key' }, _('Committed:')),
							E('span', { 'class': 'tm-spec-val', 'id': 'tm-mem-spec-commit' }, '--')
						])
					])
				])
			]);
		} else if (st.resource.indexOf('net:') === 0) {
			var ifname = st.resource.slice(4);
			var netCanvas = E('canvas', { 'class': 'tm-main-canvas' });
			var netTip = E('div', { 'class': 'tm-chart-tooltip' });
			var netBox = E('div', { 'class': 'tm-main-canvas-box net' }, [ netCanvas, netTip ]);
			this._mainCanvas = netCanvas;
			this._coreCanvases = [];

			this.attachChartHover(netBox, netCanvas, netTip, function(idx, totalLen) {
				var nh = st.netHistories[ifname];
				if (!nh) return '';
				var secsAgo = Math.round((totalLen - 1 - idx) * (st.intervalSec || 1));
				return '<strong>' + (secsAgo === 0 ? _('Now') : '-' + secsAgo + 's') + '</strong><br>'
					+ _('Receive') + ': <b>' + formatBitrate(nh.rx[idx] || 0) + '</b><br>'
					+ _('Send') + ': <b>' + formatBitrate(nh.tx[idx] || 0) + '</b>';
			});

			dom.content(detail, [
				E('div', { 'class': 'tm-detail-header' }, [
					E('div', { 'class': 'tm-detail-title' }, _('Network') + ' · ' + ifname),
					E('div', { 'class': 'tm-detail-subtitle', 'id': 'tm-net-state-hdr' }, '--')
				]),
				E('div', { 'class': 'tm-chart-section' }, [
					E('div', { 'class': 'tm-chart-caption-row' }, [
						E('span', {}, _('Throughput (Solid: Receive · Dashed: Send)')),
						E('span', { 'id': 'tm-net-scale-max' }, '1 Mbps')
					]),
					netBox,
					E('div', { 'class': 'tm-chart-caption-row' }, [
						E('span', { 'id': 'tm-net-window-lbl' }, this.getWindowLabel()),
						E('span', {}, '0')
					])
				]),
				E('div', { 'class': 'tm-metrics-split' }, [
					E('div', { 'class': 'tm-kpi-grid' }, [
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Send')),
							E('span', { 'class': 'tm-kpi-value', 'id': 'tm-net-tx' }, '--')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Receive')),
							E('span', { 'class': 'tm-kpi-value', 'id': 'tm-net-rx' }, '--')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Link speed')),
							E('span', { 'class': 'tm-kpi-value', 'id': 'tm-net-speed' }, '--')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Total Sent')),
							E('span', { 'class': 'tm-kpi-value sm', 'id': 'tm-net-tx-tot' }, '--')
						]),
						E('div', { 'class': 'tm-kpi' }, [
							E('span', { 'class': 'tm-kpi-label' }, _('Total Received')),
							E('span', { 'class': 'tm-kpi-value sm', 'id': 'tm-net-rx-tot' }, '--')
						])
					]),
					E('div', { 'class': 'tm-specs-table' }, [
						E('div', { 'class': 'tm-spec-row' }, [
							E('span', { 'class': 'tm-spec-key' }, _('Interface:')),
							E('span', { 'class': 'tm-spec-val' }, ifname)
						]),
						E('div', { 'class': 'tm-spec-row' }, [
							E('span', { 'class': 'tm-spec-key' }, _('Status:')),
							E('span', { 'class': 'tm-spec-val', 'id': 'tm-net-oper' }, '--')
						]),
						E('div', { 'class': 'tm-spec-row' }, [
							E('span', { 'class': 'tm-spec-key' }, _('RX Packets:')),
							E('span', { 'class': 'tm-spec-val', 'id': 'tm-net-rx-pkt' }, '--')
						]),
						E('div', { 'class': 'tm-spec-row' }, [
							E('span', { 'class': 'tm-spec-key' }, _('TX Packets:')),
							E('span', { 'class': 'tm-spec-val', 'id': 'tm-net-tx-pkt' }, '--')
						])
					])
				])
			]);
		}

		this.updateDetailData();
	},

	getWindowLabel: function() {
		var sec = Math.round((HISTORY_LEN - 1) * (this.state.intervalSec || 1));
		return sec + ' ' + _('seconds');
	},

	paintDetailCharts: function() {
		var st = this.state;
		var root = this._root;
		if (!root || st.resource === 'processes') return;

		if (st.resource === 'cpu') {
			var cStroke = getCssVar(root, '--tm-cpu', '#117dbb');
			var cFill = getCssVar(root, '--tm-cpu-fill', 'rgba(17,125,187,0.16)');
			var cKernel = getCssVar(root, '--tm-cpu-kernel', 'rgba(17,125,187,0.36)');
			var cGrid = getCssVar(root, '--tm-cpu-grid', 'rgba(17,125,187,0.20)');

			if (st.cpuViewMode === 'overall' && this._mainCanvas) {
				this.drawSeriesCanvas(this._mainCanvas, {
					primary: st.cpuHistory.map(function(x) { return x.total; }),
					kernel: st.showKernel ? st.cpuHistory.map(function(x) { return x.kernel; }) : null,
					strokeColor: cStroke,
					fillColor: cFill,
					kernelColor: cKernel,
					gridColor: cGrid,
					hoverIndex: st.hoverIndex
				});
			} else if (st.cpuViewMode === 'cores' && this._coreCanvases) {
				for (var i = 0; i < this._coreCanvases.length; i++) {
					var hist = st.coreHistories[i] || [];
					this.drawSeriesCanvas(this._coreCanvases[i], {
						mini: true,
						primary: hist.map(function(x) { return x.total; }),
						kernel: st.showKernel ? hist.map(function(x) { return x.kernel; }) : null,
						strokeColor: cStroke,
						fillColor: cFill,
						kernelColor: cKernel,
						gridColor: cGrid
					});
				}
			}
		} else if (st.resource === 'memory' && this._mainCanvas) {
			this.drawSeriesCanvas(this._mainCanvas, {
				primary: st.memHistory,
				strokeColor: getCssVar(root, '--tm-mem', '#8b12ae'),
				fillColor: getCssVar(root, '--tm-mem-fill', 'rgba(139,18,174,0.16)'),
				gridColor: getCssVar(root, '--tm-mem-grid', 'rgba(139,18,174,0.20)'),
				hoverIndex: st.hoverIndex
			});
		} else if (st.resource.indexOf('net:') === 0 && this._mainCanvas) {
			var nh = st.netHistories[st.resource.slice(4)];
			if (nh) {
				var peak = 100e3;
				for (var j = 0; j < nh.rx.length; j++) {
					if (nh.rx[j] > peak) peak = nh.rx[j];
					if (nh.tx[j] > peak) peak = nh.tx[j];
				}
				var maxScale = niceNetMax(peak);
				var scaleLbl = document.getElementById('tm-net-scale-max');
				if (scaleLbl) scaleLbl.textContent = formatBitrate(maxScale);

				this.drawSeriesCanvas(this._mainCanvas, {
					maxVal: maxScale,
					primary: nh.rx,
					secondary: nh.tx,
					strokeColor: getCssVar(root, '--tm-net', '#107c10'),
					fillColor: getCssVar(root, '--tm-net-fill', 'rgba(16,124,16,0.15)'),
					gridColor: getCssVar(root, '--tm-net-grid', 'rgba(16,124,16,0.20)'),
					hoverIndex: st.hoverIndex
				});
			}
		}
	},

	updateDetailData: function() {
		var st = this.state;
		var data = st.latestStats;
		if (!data || st.resource === 'processes') return;

		var setText = function(id, txt) {
			var el = document.getElementById(id);
			if (el) el.textContent = txt;
		};

		if (st.resource === 'cpu') {
			var d = st.latestCpuDelta;
			var ci = data.cpu_info || {};
			var ct = st.latestClusters || { clusters: [], isHetero: false, coreFreqMap: {} };
			setText('tm-kpi-util', Math.round(d.total) + '%');
			setText('tm-kpi-speed', formatFreq(this.getEffectiveOverallFreqKhz()));

			setText('tm-kpi-procs', String(data.procs_total || 0));
			setText('tm-kpi-threads', String(data.threads_total || 0));
			setText('tm-kpi-uptime', formatUptime(data.uptime));
			setText('tm-kpi-intr', formatRate(st.latestRates.intr));
			setText('tm-kpi-ctxt', formatRate(st.latestRates.ctxt));

			if (ct.isHetero && ct.clusters.length > 1) {
				for (var sp = 0; sp < ct.clusters.length; sp++) {
					var cObj = ct.clusters[sp];
					var govStr = cObj.governor ? (' · ' + cObj.governor) : '';
					setText('tm-cluster-spec-' + cObj.id,
						formatFreq(cObj.eff_khz) + ' / ' + formatFreq(cObj.max_khz) + govStr);
				}
			} else {
				var gov0 = (ct.clusters.length === 1 && ct.clusters[0].governor) ? (' · ' + ct.clusters[0].governor) : '';
				setText('tm-spec-max', formatFreq(ci.freq_max_khz) + gov0);
			}

			setText('tm-spec-runq', (data.procs_running || 0) + ' / ' + (data.procs_blocked || 0));
			setText('tm-cpu-window-lbl', this.getWindowLabel());

			if (Array.isArray(data.loadavg) && data.loadavg.length >= 3) {
				setText('tm-kpi-load', data.loadavg.map(function(v) { return Number(v).toFixed(2); }).join('  '));
			}

			var cpuTemp = pickCpuTemp(ci.temps);
			setText('tm-kpi-temp', cpuTemp ? (cpuTemp.temp_c.toFixed(1) + ' °C') : '--');

			// Breakdown bar
			var uEl = document.getElementById('tm-bd-user');
			var sEl = document.getElementById('tm-bd-sys');
			var iEl = document.getElementById('tm-bd-iowait');
			var qEl = document.getElementById('tm-bd-irq');
			if (uEl) uEl.style.width = d.user.toFixed(1) + '%';
			if (sEl) sEl.style.width = d.sys.toFixed(1) + '%';
			if (iEl) iEl.style.width = d.iowait.toFixed(1) + '%';
			if (qEl) qEl.style.width = d.irq.toFixed(1) + '%';
			setText('tm-bd-text',
				'U ' + d.user.toFixed(1) + '% · K ' + d.kernel.toFixed(1) + '% · IO ' + d.iowait.toFixed(1) + '%'
			);

			// Core tile headers (prefer time-weighted cluster frequency per core)
			if (st.cpuViewMode === 'cores') {
				var freqs = ci.per_core_freq_khz || [];
				for (var c = 0; c < st.latestCoreDeltas.length; c++) {
					var cf = (ct.coreFreqMap && ct.coreFreqMap[c] > 0) ? ct.coreFreqMap[c] : freqs[c];
					var fTxt = cf ? ' · ' + formatFreq(cf) : '';
					setText('tm-core-lbl-' + c, Math.round(st.latestCoreDeltas[c].total) + '%' + fTxt);
				}
			}
		} else if (st.resource === 'memory') {
			var m = data.memory || {};
			var totalKb = m.total_kb || 1;
			var usedKb = Math.max(0, totalKb - (m.available_kb || 0));
			var usedPct = clamp((usedKb / totalKb) * 100, 0, 100);
			var bufPct = clamp(((m.buffers_kb || 0) / totalKb) * 100, 0, 100 - usedPct);
			var cacheOnly = Math.max(0, (m.cached_kb || 0) + (m.sreclaimable_kb || 0) - (m.shmem_kb || 0));
			var cachePct = clamp((cacheOnly / totalKb) * 100, 0, Math.max(0, 100 - usedPct - bufPct));

			setText('tm-mem-total-hdr', formatBytesKB(m.total_kb));
			setText('tm-mem-cap-max', formatBytesKB(m.total_kb));
			setText('tm-mem-window-lbl', this.getWindowLabel());
			setText('tm-mem-used', formatBytesKB(usedKb) + ' (' + Math.round(usedPct) + '%)');
			setText('tm-mem-avail', formatBytesKB(m.available_kb));
			setText('tm-mem-cached', formatBytesKB(cacheOnly));
			setText('tm-mem-buffers', formatBytesKB(m.buffers_kb));
			setText('tm-mem-shmem', formatBytesKB(m.shmem_kb));

			if (m.swap_total_kb > 0) {
				var swUsed = Math.max(0, m.swap_total_kb - (m.swap_free_kb || 0));
				setText('tm-mem-swap', formatBytesKB(swUsed) + ' / ' + formatBytesKB(m.swap_total_kb));
			} else {
				setText('tm-mem-swap', _('Disabled'));
			}

			setText('tm-mem-spec-total', formatBytesKB(m.total_kb));
			setText('tm-mem-spec-free', formatBytesKB(m.free_kb));
			setText('tm-mem-spec-slab', formatBytesKB(m.sreclaimable_kb));
			setText('tm-mem-spec-commit', formatBytesKB(m.committed_kb));
			setText('tm-mem-comp-pct', Math.round(usedPct) + '% ' + _('In use'));

			var su = document.getElementById('tm-seg-used');
			var sb = document.getElementById('tm-seg-buf');
			var sc = document.getElementById('tm-seg-cache');
			if (su) su.style.width = usedPct.toFixed(1) + '%';
			if (sb) sb.style.width = bufPct.toFixed(1) + '%';
			if (sc) sc.style.width = cachePct.toFixed(1) + '%';
		} else if (st.resource.indexOf('net:') === 0) {
			var ifname = st.resource.slice(4);
			var nh = st.netHistories[ifname];
			if (nh) {
				var meta = nh.meta || {};
				setText('tm-net-window-lbl', this.getWindowLabel());
				setText('tm-net-state-hdr', (meta.operstate || 'unknown').toUpperCase()
					+ (meta.speed_mbps ? ' · ' + meta.speed_mbps + ' Mbps' : ''));
				setText('tm-net-tx', formatBitrate(nh.curTxBps));
				setText('tm-net-rx', formatBitrate(nh.curRxBps));
				setText('tm-net-speed', meta.speed_mbps ? (meta.speed_mbps + ' Mbps') : '--');
				setText('tm-net-tx-tot', formatBytesTotal(meta.tx_bytes));
				setText('tm-net-rx-tot', formatBytesTotal(meta.rx_bytes));
				setText('tm-net-oper', meta.operstate || 'unknown');
				setText('tm-net-rx-pkt', String(meta.rx_packets || 0));
				setText('tm-net-tx-pkt', String(meta.tx_packets || 0));
			}
		}

		this.paintDetailCharts();
	},

	confirmKill: function(proc, signal) {
		var self = this;
		var sigName = signal === 9 ? 'SIGKILL (9)' : 'SIGTERM (15)';
		ui.showModal(_('End Process'), [
			E('p', {}, _('Are you sure you want to send %s to process "%s" (PID %d)?').format(sigName, proc.name, proc.pid)),
			E('p', { 'style': 'font-family:monospace;font-size:12px;opacity:0.8;word-break:break-all;' }, proc.cmdline),
			E('div', { 'class': 'right' }, [
				E('button', {
					'class': 'btn',
					'click': ui.hideModal
				}, _('Cancel')),
				' ',
				E('button', {
					'class': 'btn cbi-button-negative important',
					'click': function() {
						ui.hideModal();
						callKill(proc.pid, signal).then(function(res) {
							if (res && res.ok) {
								ui.addNotification(null, E('p', _('Sent %s to PID %d (%s).').format(sigName, proc.pid, proc.name)), 'info');
								self.pollNow();
							} else {
								ui.addNotification(null, E('p', _('Failed to signal PID %d: %s').format(proc.pid, (res && res.error) || 'Permission denied')), 'danger');
							}
						}).catch(function(err) {
							ui.addNotification(null, E('p', _('RPC error: %s').format(err.message || err)), 'danger');
						});
					}
				}, signal === 9 ? _('Force Kill') : _('End Task'))
			])
		]);
	},

	renderProcessesTable: function() {
		var self = this;
		var st = this.state;
		var tbody = this._procTbody;
		if (!tbody) return;

		var query = (st.procSearch || '').trim().toLowerCase();
		var filtered = st.procList.filter(function(p) {
			if (!st.showKernelThreads && p.is_kernel)
				return false;
			if (!query)
				return true;
			return p.name.toLowerCase().indexOf(query) >= 0
				|| String(p.pid).indexOf(query) >= 0
				|| (p.user && p.user.toLowerCase().indexOf(query) >= 0)
				|| (p.cmdline && p.cmdline.toLowerCase().indexOf(query) >= 0);
		});

		var key = st.sortBy;
		var dir = st.sortDesc ? -1 : 1;
		filtered.sort(function(a, b) {
			var cmp = 0;
			if (key === 'name') {
				cmp = textCollator
					? textCollator.compare(a.name, b.name)
					: a.name.toLowerCase().localeCompare(b.name.toLowerCase());
			} else if (key === 'user') {
				var ua = a.user || '', ub = b.user || '';
				cmp = textCollator
					? textCollator.compare(ua, ub)
					: ua.toLowerCase().localeCompare(ub.toLowerCase());
			} else if (key === 'state') {
				cmp = a.state < b.state ? -1 : (a.state > b.state ? 1 : 0);
			} else if (key === 'pid') {
				cmp = a.pid - b.pid;
			} else if (key === 'threads') {
				cmp = a.threads - b.threads;
			} else if (key === 'mem') {
				cmp = a.rss_kb - b.rss_kb;
			} else {
				cmp = a.cpu_pct - b.cpu_pct;
			}
			if (cmp !== 0) return cmp * dir;
			return a.pid - b.pid;
		});

		var isDark = this.isDarkActive();
		var stateLabels = {
			R: _('Running'),
			S: _('Sleeping'),
			D: _('Disk sleep'),
			Z: _('Zombie'),
			T: _('Stopped'),
			I: _('Idle')
		};

		var rows = [];
		var selectedObj = null;

		for (var i = 0; i < filtered.length; i++) {
			(function(p) {
				var isSel = (st.selectedPid === p.pid);
				if (isSel) selectedObj = p;

				var badgeCls = 'tm-proc-badge';
				if (p.state === 'R') badgeCls += ' running';
				else if (p.state === 'Z') badgeCls += ' zombie';

				var iconCls = 'tm-proc-dot';
				if (p.is_kernel) iconCls += ' kernel';
				else if (p.state === 'R') iconCls += ' running';

				rows.push(E('tr', {
					'class': isSel ? 'selected' : '',
					'click': function() {
						st.selectedPid = p.pid;
						self.renderProcessesTable();
					}
				}, [
					E('td', { 'class': 'tm-col-name' }, [
						E('div', { 'class': 'tm-proc-name-cell', 'title': p.cmdline }, [
							E('span', { 'class': iconCls }),
							E('span', { 'class': 'tm-proc-name-text' }, p.name)
						])
					]),
					E('td', { 'class': 'num tm-col-pid' }, String(p.pid)),
					E('td', { 'class': 'num tm-col-user', 'title': p.user || '' }, p.user || '--'),
					E('td', { 'class': 'num tm-col-state' }, [ E('span', { 'class': badgeCls }, stateLabels[p.state] || p.state) ]),
					E('td', {
						'class': 'num tm-col-cpu tm-metric-cell',
						'style': heatBg(p.cpu_pct, isDark) ? ('background:' + heatBg(p.cpu_pct, isDark)) : ''
					}, p.cpu_pct.toFixed(1) + '%'),
					E('td', {
						'class': 'num tm-col-mem tm-metric-cell',
						'style': heatBg(p.mem_pct, isDark) ? ('background:' + heatBg(p.mem_pct, isDark)) : ''
					}, formatBytesKB(p.rss_kb)),
					E('td', { 'class': 'num tm-col-threads' }, String(p.threads)),
					E('td', { 'class': 'num tm-col-core' }, 'CPU ' + p.cpu_last)
				]));
			})(filtered[i]);
		}

		dom.content(tbody, rows.length ? rows : [
			E('tr', {}, [
				E('td', { 'colspan': '8', 'style': 'text-align:center;padding:24px;color:var(--tm-text-muted);' },
					st.procList.length ? _('No matching processes.') : _('Loading processes...'))
			])
		]);

		// Update Win11 live header percentages (CPU % and Memory %)
		var thCpu = document.getElementById('tm-th-cpu-pct');
		if (thCpu) thCpu.textContent = Math.round(st.latestCpuDelta.total) + '%';
		var thMem = document.getElementById('tm-th-mem-pct');
		if (thMem && st.latestStats && st.latestStats.memory) {
			var mm = st.latestStats.memory;
			var mUsed = Math.max(0, (mm.total_kb || 0) - (mm.available_kb || 0));
			var mPct = mm.total_kb > 0 ? Math.round((mUsed / mm.total_kb) * 100) : 0;
			thMem.textContent = mPct + '%';
		}

		// Update summary & sort indicators
		var sumEl = document.getElementById('tm-proc-summary');
		if (sumEl) {
			sumEl.textContent = _('Showing %d of %d processes · %d threads')
				.format(filtered.length, st.procMeta.total, st.procMeta.threads);
		}

		var ths = this._procViewEl ? this._procViewEl.querySelectorAll('th[data-sort]') : [];
		for (var t = 0; t < ths.length; t++) {
			var k = ths[t].getAttribute('data-sort');
			if (k === st.sortBy)
				ths[t].setAttribute('aria-sort', st.sortDesc ? 'descending' : 'ascending');
			else
				ths[t].removeAttribute('aria-sort');
		}

		// Update bottom detail bar
		var cmdEl = document.getElementById('tm-proc-cmd');
		var termBtn = document.getElementById('tm-btn-term');
		var killBtn = document.getElementById('tm-btn-kill');
		if (selectedObj) {
			if (cmdEl) {
				cmdEl.textContent = 'PID ' + selectedObj.pid
					+ ' · ' + (selectedObj.user || '--')
					+ ' · ' + (stateLabels[selectedObj.state] || selectedObj.state)
					+ ' · ' + selectedObj.threads + 'T · CPU ' + selectedObj.cpu_last
					+ ' — ' + selectedObj.cmdline;
			}
			if (termBtn) {
				termBtn.disabled = (selectedObj.pid <= 1);
				termBtn.onclick = function() { self.confirmKill(selectedObj, 15); };
			}
			if (killBtn) {
				killBtn.disabled = (selectedObj.pid <= 1);
				killBtn.onclick = function() { self.confirmKill(selectedObj, 9); };
			}
		} else {
			if (cmdEl) cmdEl.textContent = _('Select a process to inspect its command line or end the task.');
			if (termBtn) { termBtn.disabled = true; termBtn.onclick = null; }
			if (killBtn) { killBtn.disabled = true; killBtn.onclick = null; }
		}
	},

	detectHostDarkMode: function() {
		var docEl = document.documentElement;
		var body = document.body;
		var sysDark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);

		// 1. Modern luci-theme-argon (jerrykuku/luci-theme-argon >= 2.4 with data-argon-mode)
		var argonMode = docEl ? docEl.getAttribute('data-argon-mode') : null;
		if (argonMode === 'dark') return true;
		if (argonMode === 'light') return false;
		if (argonMode === 'normal') return sysDark;

		// 2. Standard LuCI / generic theme attributes
		var dm = (docEl && docEl.getAttribute('data-darkmode')) || (body && body.getAttribute('data-darkmode'));
		if (dm === 'true' || dm === '1' || dm === 'dark') return true;
		if (dm === 'false' || dm === '0' || dm === 'light') return false;

		var dt = (docEl && docEl.getAttribute('data-theme')) || (body && body.getAttribute('data-theme'));
		if (dt === 'dark') return true;
		if (dt === 'light') return false;

		if ((docEl && docEl.classList.contains('dark')) || (body && body.classList.contains('dark')))
			return true;

		// 3. Actual rendered host page background & text luminance
		//    (accurately catches classic Argon v2.3.x inline <style> dark.css, wallpaper/glass, and any custom theme)
		if (window.getComputedStyle) {
			var probes = [
				document.getElementById('maincontent'),
				document.querySelector('.main-right'),
				document.querySelector('.main'),
				body,
				docEl
			];
			for (var p = 0; p < probes.length; p++) {
				if (!probes[p]) continue;
				var lum = parseRgbLuminance(getComputedStyle(probes[p]).backgroundColor);
				if (lum != null) {
					if (lum < 0.45) return true;
					if (lum > 0.55) return false;
				}
			}
			// If backgrounds are transparent (e.g. wallpaper mode), infer from body text color
			if (body) {
				var txtLum = parseRgbLuminance(getComputedStyle(body).color);
				if (txtLum != null) {
					if (txtLum > 0.6) return true;
					if (txtLum < 0.4) return false;
				}
			}
		}

		// 4. Fallback to OS preference
		return sysDark;
	},

	isDarkActive: function() {
		var st = this.state;
		if (st.theme === 'dark') return true;
		if (st.theme === 'light') return false;
		return this.detectHostDarkMode();
	},

	syncTheme: function(repaint) {
		if (!this._root) return;
		var dark = this.isDarkActive();
		var next = dark ? 'dark' : 'light';
		var prev = this._root.getAttribute('data-tm-effective-theme');
		this._root.setAttribute('data-tm-effective-theme', next);
		if (repaint && prev !== next) {
			this.updateSidebarData();
			this.paintDetailCharts();
			if (this.state.resource === 'processes')
				this.renderProcessesTable();
		}
	},

	watchHostTheme: function() {
		var self = this;
		var onThemeChange = function() {
			if (self.state.theme === 'auto')
				self.syncTheme(true);
		};

		if (window.matchMedia) {
			var mq = window.matchMedia('(prefers-color-scheme: dark)');
			if (mq.addEventListener)
				mq.addEventListener('change', onThemeChange);
			else if (mq.addListener)
				mq.addListener(onThemeChange);
		}

		if (typeof MutationObserver === 'function') {
			var obs = new MutationObserver(onThemeChange);
			var opts = { attributes: true, attributeFilter: [ 'data-argon-mode', 'data-darkmode', 'data-theme', 'class', 'style' ] };
			if (document.documentElement)
				obs.observe(document.documentElement, opts);
			if (document.body)
				obs.observe(document.body, opts);
		}
	},

	pollNow: function() {
		var self = this;
		if (this._pollingBusy) return Promise.resolve();
		this._pollingBusy = true;

		var tasks = [ callStats() ];
		if (this.state.resource === 'processes')
			tasks.push(callProcesses());

		return Promise.all(tasks).then(function(results) {
			self.ingestStats(results[0]);
			if (results[1])
				self.ingestProcesses(results[1]);

			self.updateSidebarData();
			if (self.state.resource === 'processes') {
				self.renderProcessesTable();
			} else {
				self.updateDetailData();
			}
		}).catch(function() {
			// Ignore transient poll errors
		}).finally(function() {
			self._pollingBusy = false;
		});
	},

	configurePolling: function(intervalSec) {
		this.state.intervalSec = intervalSec;
		if (this._pollFn) {
			poll.remove(this._pollFn);
			this._pollFn = null;
		}
		if (this._fastTimer) {
			window.clearInterval(this._fastTimer);
			this._fastTimer = null;
		}

		var dot = document.getElementById('tm-live-dot');
		if (dot) dot.classList.toggle('paused', intervalSec <= 0);

		var self = this;
		if (intervalSec > 0 && intervalSec < 1) {
			this._fastTimer = window.setInterval(function() {
				if (!document.hidden && self._root && document.body.contains(self._root))
					self.pollNow();
			}, Math.round(intervalSec * 1000));
		} else if (intervalSec >= 1) {
			this._pollFn = function() {
				return self.pollNow();
			};
			poll.add(this._pollFn, intervalSec);
		}
		this.updateDetailData();
	},

	render: function(initialStats) {
		var self = this;
		var st = this.state;

		if (initialStats && initialStats._error) {
			return E('div', { 'class': 'alert-message warning' }, [
				E('h4', {}, _('Task Manager backend unavailable')),
				E('p', {}, _('Could not reach ubus service "luci.taskmanager". Please ensure rpcd-mod-ucode is installed and run "/etc/init.d/rpcd restart".')),
				E('pre', {}, initialStats._error)
			]);
		}

		this.ingestStats(initialStats);
		var ci = (initialStats && initialStats.cpu_info) ? initialStats.cpu_info : {};

		// Titlebar controls
		var speedSelect = E('select', {
			'class': 'tm-select',
			'aria-label': _('Update speed'),
			'change': function(ev) {
				var val = parseFloat(ev.target.value);
				if (val > 0) savePrefs({ intervalSec: val });
				self.configurePolling(val);
			}
		}, [
			E('option', { 'value': '0.5', 'selected': st.intervalSec === 0.5 ? 'selected' : null }, _('High (0.5s)')),
			E('option', { 'value': '1', 'selected': st.intervalSec === 1 ? 'selected' : null }, _('Normal (1s)')),
			E('option', { 'value': '2', 'selected': st.intervalSec === 2 ? 'selected' : null }, _('Low (2s)')),
			E('option', { 'value': '0' }, _('Paused'))
		]);

		var themeSelect = E('select', {
			'class': 'tm-select',
			'aria-label': _('Theme'),
			'change': function(ev) {
				st.theme = ev.target.value;
				savePrefs({ theme: st.theme });
				if (st.theme === 'auto')
					self._root.removeAttribute('data-tm-theme');
				else
					self._root.setAttribute('data-tm-theme', st.theme);
				self.syncTheme(false);
				self.updateSidebarData();
				self.paintDetailCharts();
				if (st.resource === 'processes')
					self.renderProcessesTable();
			}
		}, [
			E('option', { 'value': 'auto', 'selected': st.theme === 'auto' ? 'selected' : null }, _('Theme: Auto')),
			E('option', { 'value': 'light', 'selected': st.theme === 'light' ? 'selected' : null }, _('Theme: Light')),
			E('option', { 'value': 'dark', 'selected': st.theme === 'dark' ? 'selected' : null }, _('Theme: Dark'))
		]);

		// Unified sidebar + detail DOM
		this._sidebarEl = E('div', { 'class': 'tm-sidebar' });
		this._detailEl = E('div', { 'class': 'tm-detail' });

		// Processes tab DOM (semantic sortable table with header buttons and aria-sort)
		var makeTh = function(label, sortKey, alignCls, extraCls, kpiId) {
			var cls = [ alignCls || '', extraCls || '', 'tm-th-sortable', kpiId ? 'tm-th-has-kpi' : '' ].join(' ').trim();
			var btnContent;
			if (kpiId) {
				btnContent = [
					E('div', { 'class': 'tm-th-metric' }, [
						E('span', { 'class': 'tm-th-kpi', 'id': kpiId }, '0%'),
						E('span', { 'class': 'tm-th-lbl' }, [
							label,
							E('span', { 'class': 'tm-sort-arrow', 'aria-hidden': 'true' })
						])
					])
				];
			} else {
				btnContent = [
					E('span', { 'class': 'tm-th-lbl' }, [
						label,
						E('span', { 'class': 'tm-sort-arrow', 'aria-hidden': 'true' })
					])
				];
			}
			var sortBtn = E('button', {
				'type': 'button',
				'class': 'tm-th-btn',
				'aria-description': 'Sortable',
				'click': function() {
					if (st.sortBy === sortKey)
						st.sortDesc = !st.sortDesc;
					else {
						st.sortBy = sortKey;
						st.sortDesc = (sortKey === 'cpu' || sortKey === 'mem' || sortKey === 'threads');
					}
					self.renderProcessesTable();
					var sr = document.getElementById('tm-sort-status');
					if (sr)
						sr.textContent = label + ' ' + (st.sortDesc ? 'descending' : 'ascending');
				}
			}, btnContent);
			return E('th', {
				'scope': 'col',
				'class': cls,
				'data-sort': sortKey
			}, [ sortBtn ]);
		};

		this._procTbody = E('tbody');
		this._procViewEl = E('div', { 'class': 'tm-proc-view', 'style': 'display:none;' }, [
			E('div', { 'class': 'tm-sr-only', 'role': 'status', 'id': 'tm-sort-status' }, ''),
			E('div', { 'class': 'tm-proc-toolbar' }, [
				E('div', { 'class': 'tm-proc-search-wrap' }, [
					E('input', {
						'type': 'search',
						'class': 'tm-input tm-proc-search',
						'placeholder': _('Type a name, PID, user, or command...'),
						'input': function(ev) {
							st.procSearch = ev.target.value;
							self.renderProcessesTable();
						}
					}),
					E('label', { 'class': 'tm-check-label' }, [
						E('input', {
							'type': 'checkbox',
							'change': function(ev) {
								st.showKernelThreads = !!ev.target.checked;
								self.renderProcessesTable();
							}
						}),
						_('Kernel threads')
					])
				]),
				E('div', { 'class': 'tm-proc-summary' }, [
					E('span', { 'id': 'tm-proc-summary' }, '')
				])
			]),
			E('div', { 'class': 'tm-proc-table-wrap', 'role': 'region', 'aria-labelledby': 'tm-proc-caption', 'tabindex': '0' }, [
				E('table', { 'class': 'tm-proc-table' }, [
					E('caption', { 'class': 'tm-sr-only', 'id': 'tm-proc-caption' }, _('Processes')),
					E('thead', {}, [
						E('tr', {}, [
							makeTh(_('Name'), 'name', '', 'tm-col-name'),
							makeTh(_('PID'), 'pid', 'num', 'tm-col-pid'),
							makeTh(_('User'), 'user', 'num', 'tm-col-user'),
							makeTh(_('Status'), 'state', 'num', 'tm-col-state'),
							makeTh('CPU', 'cpu', 'num', 'tm-col-cpu', 'tm-th-cpu-pct'),
							makeTh(_('Memory'), 'mem', 'num', 'tm-col-mem', 'tm-th-mem-pct'),
							makeTh(_('Threads'), 'threads', 'num', 'tm-col-threads'),
							E('th', { 'scope': 'col', 'class': 'num tm-col-core' }, [
								E('span', { 'class': 'tm-th-lbl' }, _('CPU Core'))
							])
						])
					]),
					this._procTbody
				])
			]),
			E('div', { 'class': 'tm-proc-detail-bar' }, [
				E('div', { 'class': 'tm-proc-cmd', 'id': 'tm-proc-cmd' },
					_('Select a process to inspect its command line or end the task.')),
				E('div', { 'class': 'tm-proc-actions' }, [
					E('button', { 'type': 'button', 'class': 'tm-btn', 'id': 'tm-btn-term', 'disabled': 'disabled' }, _('End task')),
					E('button', { 'type': 'button', 'class': 'tm-btn danger', 'id': 'tm-btn-kill', 'disabled': 'disabled' }, _('Force kill'))
				])
			])
		]);

		this._root = E('div', { 'class': 'tm-root' }, [
			E('div', { 'class': 'tm-titlebar' }, [
				E('div', { 'class': 'tm-titlebar-left' }, [
					E('div', { 'class': 'tm-title-brand' }, [
						E('span', { 'class': 'tm-app-icon' }, [
							svgEl([ 'M3 13h3l2.5-6 4 11 2.5-5H21' ])
						]),
						E('span', { 'class': 'tm-title' }, _('Task Manager'))
					]),
					E('span', { 'class': 'tm-title-sep' }),
					E('div', { 'class': 'tm-host-badge', 'title': (ci.hostname || 'OpenWrt') + (ci.arch ? (' · ' + ci.arch) : '') }, [
						E('span', { 'class': 'tm-host-name' }, ci.hostname || 'OpenWrt'),
						ci.arch ? E('span', { 'class': 'tm-host-arch' }, ci.arch) : ''
					])
				]),
				E('div', { 'class': 'tm-titlebar-controls' }, [
					E('span', { 'class': 'tm-control-label' }, [
						E('span', { 'class': 'tm-live-dot', 'id': 'tm-live-dot' }),
						_('Update speed')
					]),
					speedSelect,
					themeSelect
				])
			]),
			E('div', { 'class': 'tm-shell' }, [
				this._sidebarEl,
				E('div', { 'class': 'tm-workspace' }, [
					this._detailEl,
					this._procViewEl
				])
			])
		]);

		// Sync initial theme (honoring saved preference or Argon / host LuCI theme) & watch for live changes
		if (st.theme !== 'auto')
			this._root.setAttribute('data-tm-theme', st.theme);
		this.syncTheme(false);
		this.watchHostTheme();

		// Build initial performance views & schedule immediate delta sample
		this.buildSidebar();
		this.renderDetailPanel();

		var onResize = function() {
			self.updateSidebarData();
			self.paintDetailCharts();
		};
		window.addEventListener('resize', onResize);
		if (typeof ResizeObserver === 'function' && this._root) {
			new ResizeObserver(onResize).observe(this._root);
		}

		// Re-sync theme once DOM & host stylesheets finish painting, then start polling
		window.setTimeout(function() {
			if (self.state.theme === 'auto')
				self.syncTheme(true);
		}, 120);

		window.setTimeout(function() {
			self.pollNow().then(function() {
				self.configurePolling(self.state.intervalSec || 1);
			});
		}, 350);

		return this._root;
	}
});
