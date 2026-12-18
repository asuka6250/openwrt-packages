'use strict';

import { readfile, lsdir, popen } from 'fs';

function safe_int(val) {
	if (val == null)
		return 0;
	let n = int(val);
	return (n == n) ? n : 0;
}

function read_trimmed(path) {
	let data = readfile(path);
	if (data == null)
		return null;
	// Strip embedded/trailing NULs (common in /proc/device-tree/*) and whitespace
	data = join('', split(data, '\x00'));
	return trim(data);
}

// Cache UID -> username map from /etc/passwd
let uid_cache = null;
function load_uid_map() {
	let map = {};
	let content = readfile('/etc/passwd');
	if (!content)
		return map;
	for (let line in split(content, '\n')) {
		if (!length(line))
			continue;
		let parts = split(line, ':');
		if (length(parts) >= 3)
			map[parts[2]] = parts[0];
	}
	return map;
}

function get_username(uid_str) {
	if (uid_cache == null)
		uid_cache = load_uid_map();
	return uid_cache[uid_str] ?? uid_str;
}

// Cache static CPU/board hardware metadata
let static_hw_info = null;
function get_static_hw_info() {
	if (static_hw_info != null)
		return static_hw_info;

	let model = null;
	let hardware = null;
	let system_type = null;
	let cpuinfo = readfile('/proc/cpuinfo');
	if (cpuinfo) {
		for (let line in split(cpuinfo, '\n')) {
			let m = match(line, /^([^:]+):[ \t]*(.+)$/);
			if (!m)
				continue;
			let key = lc(trim(m[1]));
			let val = trim(m[2]);
			if (key == 'model name' && !model)
				model = val;
			else if (key == 'cpu model' && !model)
				model = val;
			else if (key == 'hardware' && !hardware)
				hardware = val;
			else if (key == 'system type' && !system_type)
				system_type = val;
		}
	}

	let board = read_trimmed('/proc/device-tree/model')
		?? read_trimmed('/sys/devices/virtual/dmi/id/product_name')
		?? read_trimmed('/tmp/sysinfo/model');

	let cpu_label = model ?? hardware ?? system_type ?? board ?? 'OpenWrt CPU';
	let kernel = read_trimmed('/proc/sys/kernel/osrelease') ?? '';
	let hostname = read_trimmed('/proc/sys/kernel/hostname') ?? 'OpenWrt';

	// Detect architecture from /etc/openwrt_release if available
	let arch = '';
	let release = readfile('/etc/openwrt_release');
	if (release) {
		for (let line in split(release, '\n')) {
			let m = match(trim(line), /^DISTRIB_ARCH=['"]?([^'"]+)['"]?$/);
			if (m) {
				arch = m[1];
				break;
			}
		}
	}

	static_hw_info = {
		model: cpu_label,
		board: board ?? '',
		arch: arch,
		kernel: kernel,
		hostname: hostname
	};
	return static_hw_info;
}

function parse_cpu_line(fields) {
	return {
		user:    safe_int(fields[1]),
		nice:    safe_int(fields[2]),
		system:  safe_int(fields[3]),
		idle:    safe_int(fields[4]),
		iowait:  safe_int(fields[5]),
		irq:     safe_int(fields[6]),
		softirq: safe_int(fields[7]),
		steal:   safe_int(fields[8])
	};
}

function read_proc_stat() {
	let content = readfile('/proc/stat');
	let total = null;
	let cores = [];
	let ctxt = 0;
	let intr = 0;
	let procs_running = 0;
	let procs_blocked = 0;

	if (!content)
		return { total, cores, ctxt, intr, procs_running, procs_blocked };

	for (let line in split(content, '\n')) {
		if (!length(line))
			continue;
		let fields = split(trim(line), /[ \t]+/);
		let tag = fields[0];
		if (tag == 'cpu') {
			total = parse_cpu_line(fields);
		} else {
			let cm = match(tag, /^cpu([0-9]+)$/);
			if (cm) {
				let c = parse_cpu_line(fields);
				c.id = safe_int(cm[1]);
				push(cores, c);
			} else if (tag == 'ctxt') {
				ctxt = safe_int(fields[1]);
			} else if (tag == 'intr') {
				intr = safe_int(fields[1]);
			} else if (tag == 'procs_running') {
				procs_running = safe_int(fields[1]);
			} else if (tag == 'procs_blocked') {
				procs_blocked = safe_int(fields[1]);
			}
		}
	}

	return { total, cores, ctxt, intr, procs_running, procs_blocked };
}

// Cached fixed-clock CPU frequency fallback for MIPS / fixed-clock SoCs without cpufreq
let fixed_freq_checked = false;
let fixed_freq_khz = 0;

function detect_fixed_cpu_freq_khz() {
	if (fixed_freq_checked)
		return fixed_freq_khz;
	fixed_freq_checked = true;

	// 1. Common Clock Framework debugfs (/sys/kernel/debug/clk/cpu*/clk_rate in Hz)
	let clk_paths = [
		'/sys/kernel/debug/clk/cpu/clk_rate',
		'/sys/kernel/debug/clk/cpu_clk/clk_rate',
		'/sys/kernel/debug/clk/cpuclk/clk_rate',
		'/sys/kernel/debug/clk/cpuss/clk_rate'
	];
	for (let p in clk_paths) {
		let s = read_trimmed(p);
		if (s && match(s, /^[0-9]+$/)) {
			let hz = safe_int(s);
			if (hz >= 10000000 && hz <= 10000000000) {
				fixed_freq_khz = int(hz / 1000);
				return fixed_freq_khz;
			}
		}
	}

	// 2. Device Tree binary clock-frequency (4-byte or 8-byte big-endian Hz)
	let dt_paths = [
		'/proc/device-tree/cpus/cpu@0/clock-frequency',
		'/sys/firmware/devicetree/base/cpus/cpu@0/clock-frequency'
	];
	for (let p in dt_paths) {
		let raw = readfile(p, 16);
		if (raw && (length(raw) == 4 || length(raw) == 8)) {
			let off = length(raw) == 8 ? 4 : 0;
			let hz = (ord(raw, off) << 24)
				| (ord(raw, off + 1) << 16)
				| (ord(raw, off + 2) << 8)
				| ord(raw, off + 3);
			if (hz >= 10000000 && hz <= 10000000000) {
				fixed_freq_khz = int(hz / 1000);
				return fixed_freq_khz;
			}
		}
	}

	// 3. Boot kernel log fallback (e.g., MT7628 "CPU Clock: 580MHz", ath79 "Clocks: CPU:775.000MHz")
	let pipe = popen('dmesg', 'r');
	if (pipe) {
		let log = pipe.read('all');
		pipe.close();
		if (log) {
			for (let line in split(log, '\n')) {
				let m = match(line, /CPU[ \t]*Clock[ \t]*:?[ \t]*([0-9]+(\.[0-9]+)?)[ \t]*MHz/i)
					?? match(line, /Clocks:.*CPU[ \t]*:?[ \t]*([0-9]+(\.[0-9]+)?)[ \t]*MHz/i);
				if (m) {
					let khz = int(+m[1] * 1000);
					if (khz == khz && khz >= 10000 && khz <= 10000000) {
						fixed_freq_khz = khz;
						return fixed_freq_khz;
					}
				}
			}
		}
	}

	return 0;
}

function read_time_in_state(path) {
	let txt = readfile(path);
	if (!txt)
		return null;
	let map = {};
	let count = 0;
	for (let line in split(txt, '\n')) {
		let m = match(trim(line), /^([0-9]+)[ \t]+([0-9]+)$/);
		if (m) {
			map[m[1]] = safe_int(m[2]);
			count++;
		}
	}
	return count > 0 ? map : null;
}

function read_cpu_frequencies(core_count) {
	let per_core = [];
	for (let i = 0; i < core_count; i++)
		push(per_core, 0);

	let clusters = [];
	let max_khz = 0;
	let policies = lsdir('/sys/devices/system/cpu/cpufreq');
	if (policies) {
		for (let p in policies) {
			let pm = match(p, /^policy([0-9]+)$/);
			if (!pm)
				continue;
			let base = '/sys/devices/system/cpu/cpufreq/' + p;
			let rel_s = read_trimmed(base + '/related_cpus') ?? read_trimmed(base + '/affected_cpus');
			let cpus = [];
			if (rel_s) {
				for (let tok in split(rel_s, /[ \t]+/)) {
					if (match(tok, /^[0-9]+$/))
						push(cpus, safe_int(tok));
				}
			}
			let cur_s = read_trimmed(base + '/cpuinfo_cur_freq') ?? read_trimmed(base + '/scaling_cur_freq');
			let max_s = read_trimmed(base + '/cpuinfo_max_freq') ?? read_trimmed(base + '/scaling_max_freq');
			let min_s = read_trimmed(base + '/cpuinfo_min_freq') ?? read_trimmed(base + '/scaling_min_freq');
			let gov = read_trimmed(base + '/scaling_governor') ?? '';
			let cur = cur_s ? safe_int(cur_s) : 0;
			let mx = max_s ? safe_int(max_s) : 0;
			let mn = min_s ? safe_int(min_s) : 0;
			let tis = read_time_in_state(base + '/stats/time_in_state');

			if (mx > max_khz)
				max_khz = mx;
			for (let cid in cpus) {
				if (cid >= 0 && cid < core_count && cur > 0)
					per_core[cid] = cur;
			}

			push(clusters, {
				id: safe_int(pm[1]),
				cpus: cpus,
				role: 'uniform',
				cur_khz: cur,
				max_khz: mx,
				min_khz: mn,
				governor: gov,
				time_in_state: tis
			});
		}
	}

	// Sort clusters by policy id ascending
	for (let i = 0; i < length(clusters); i++) {
		for (let j = i + 1; j < length(clusters); j++) {
			if (clusters[j].id < clusters[i].id) {
				let tmp = clusters[i];
				clusters[i] = clusters[j];
				clusters[j] = tmp;
			}
		}
	}

	// Classify big / little / mid clusters when max frequencies differ
	if (length(clusters) > 1) {
		let lo_max = clusters[0].max_khz;
		let hi_max = clusters[0].max_khz;
		for (let c in clusters) {
			if (c.max_khz > 0 && (lo_max == 0 || c.max_khz < lo_max))
				lo_max = c.max_khz;
			if (c.max_khz > hi_max)
				hi_max = c.max_khz;
		}
		if (hi_max > lo_max && lo_max > 0) {
			for (let c in clusters) {
				if (c.max_khz == hi_max)
					c.role = 'big';
				else if (c.max_khz == lo_max)
					c.role = 'little';
				else
					c.role = 'mid';
			}
		}
	}

	// Per-core fallback when cpufreq/policy* is missing or incomplete
	let sum_cur = 0;
	let cnt_cur = 0;
	for (let i = 0; i < core_count; i++) {
		if (per_core[i] <= 0) {
			let base = sprintf('/sys/devices/system/cpu/cpu%d/cpufreq', i);
			let cur_s = read_trimmed(base + '/cpuinfo_cur_freq') ?? read_trimmed(base + '/scaling_cur_freq');
			let max_s = read_trimmed(base + '/cpuinfo_max_freq') ?? read_trimmed(base + '/scaling_max_freq');
			let cur = cur_s ? safe_int(cur_s) : 0;
			let mx = max_s ? safe_int(max_s) : 0;
			per_core[i] = cur;
			if (mx > max_khz)
				max_khz = mx;
		}
		if (per_core[i] > 0) {
			sum_cur += per_core[i];
			cnt_cur++;
		}
	}

	// Fallback to /proc/cpuinfo "cpu MHz" (e.g., x86 VMs or systems without cpufreq)
	if (cnt_cur == 0) {
		let cpuinfo = readfile('/proc/cpuinfo');
		if (cpuinfo) {
			let idx = 0;
			for (let line in split(cpuinfo, '\n')) {
				let m = match(line, /^cpu MHz[ \t]*:[ \t]*([0-9.]+)/);
				if (m) {
					let khz = int(m[1] * 1000);
					if (khz == khz && khz > 0) {
						if (idx < length(per_core))
							per_core[idx] = khz;
						sum_cur += khz;
						cnt_cur++;
						idx++;
					}
				}
			}
		}
	}

	// Final fallback for fixed-clock MIPS / ARM routers without cpufreq or "cpu MHz"
	if (cnt_cur == 0) {
		let fixed = detect_fixed_cpu_freq_khz();
		if (fixed > 0) {
			for (let i = 0; i < core_count; i++)
				per_core[i] = fixed;
			sum_cur = fixed * core_count;
			cnt_cur = core_count;
			if (max_khz == 0)
				max_khz = fixed;
		}
	}

	return {
		cur_khz: cnt_cur > 0 ? int(sum_cur / cnt_cur) : 0,
		max_khz: max_khz > 0 ? max_khz : (cnt_cur > 0 ? int(sum_cur / cnt_cur) : 0),
		per_core_khz: per_core,
		clusters: clusters
	};
}

function read_temperatures() {
	let temps = [];
	let zones = lsdir('/sys/class/thermal');
	if (zones) {
		for (let z in zones) {
			if (!match(z, /^thermal_zone[0-9]+$/))
				continue;
			let base = '/sys/class/thermal/' + z;
			let t_str = read_trimmed(base + '/temp');
			if (!t_str)
				continue;
			let raw = safe_int(t_str);
			if (raw <= -50000 || raw >= 200000)
				continue;
			let label = read_trimmed(base + '/type') ?? z;
			push(temps, {
				label: label,
				temp_c: raw / 1000.0
			});
		}
	}

	if (length(temps) == 0) {
		let hwmons = lsdir('/sys/class/hwmon');
		if (hwmons) {
			for (let h in hwmons) {
				let base = '/sys/class/hwmon/' + h;
				let hname = read_trimmed(base + '/name') ?? h;
				let entries = lsdir(base);
				if (!entries)
					continue;
				for (let e in entries) {
					let m = match(e, /^temp([0-9]+)_input$/);
					if (!m)
						continue;
					let t_str = read_trimmed(base + '/' + e);
					if (!t_str)
						continue;
					let raw = safe_int(t_str);
					if (raw <= -50000 || raw >= 200000)
						continue;
					let lbl = read_trimmed(sprintf('%s/temp%s_label', base, m[1])) ?? hname;
					push(temps, {
						label: lbl,
						temp_c: raw / 1000.0
					});
				}
			}
		}
	}

	return temps;
}

function read_meminfo() {
	let content = readfile('/proc/meminfo');
	let mem = {
		total_kb: 0,
		free_kb: 0,
		available_kb: 0,
		buffers_kb: 0,
		cached_kb: 0,
		sreclaimable_kb: 0,
		shmem_kb: 0,
		swap_total_kb: 0,
		swap_free_kb: 0,
		committed_kb: 0
	};

	if (!content)
		return mem;

	for (let line in split(content, '\n')) {
		let m = match(line, /^([^:]+):[ \t]*([0-9]+)/);
		if (!m)
			continue;
		let key = m[1];
		let val = safe_int(m[2]);
		if (key == 'MemTotal')            mem.total_kb = val;
		else if (key == 'MemFree')        mem.free_kb = val;
		else if (key == 'MemAvailable')   mem.available_kb = val;
		else if (key == 'Buffers')        mem.buffers_kb = val;
		else if (key == 'Cached')         mem.cached_kb = val;
		else if (key == 'SReclaimable')   mem.sreclaimable_kb = val;
		else if (key == 'Shmem')          mem.shmem_kb = val;
		else if (key == 'SwapTotal')      mem.swap_total_kb = val;
		else if (key == 'SwapFree')       mem.swap_free_kb = val;
		else if (key == 'Committed_AS')   mem.committed_kb = val;
	}

	// Fallback if kernel doesn't report MemAvailable
	if (mem.available_kb == 0 && mem.total_kb > 0)
		mem.available_kb = mem.free_kb + mem.buffers_kb + mem.cached_kb;

	return mem;
}

function read_network() {
	let content = readfile('/proc/net/dev');
	let ifaces = [];
	if (!content)
		return ifaces;

	let lines = split(content, '\n');
	for (let i = 2; i < length(lines); i++) {
		let line = trim(lines[i]);
		if (!length(line))
			continue;
		let colon = index(line, ':');
		if (colon < 0)
			continue;
		let name = trim(substr(line, 0, colon));
		if (name == 'lo')
			continue;
		let rest = trim(substr(line, colon + 1));
		let f = split(rest, /[ \t]+/);
		if (length(f) < 10)
			continue;

		let rx_bytes = safe_int(f[0]);
		let tx_bytes = safe_int(f[8]);

		// Skip idle kernel placeholder/stub virtual interfaces (keep them if they actually carry traffic)
		if (rx_bytes == 0 && tx_bytes == 0
			&& match(name, /^(dummy|teql|sit|tunl|ip6tnl|ip6gre|gre|gretap|erspan)[0-9]*$/))
			continue;

		let operstate = read_trimmed('/sys/class/net/' + name + '/operstate') ?? 'unknown';
		let speed_s = read_trimmed('/sys/class/net/' + name + '/speed');
		let speed_mbps = speed_s ? safe_int(speed_s) : 0;
		if (speed_mbps < 0)
			speed_mbps = 0;

		push(ifaces, {
			name: name,
			rx_bytes: rx_bytes,
			rx_packets: safe_int(f[1]),
			tx_bytes: tx_bytes,
			tx_packets: safe_int(f[9]),
			operstate: operstate,
			speed_mbps: speed_mbps
		});
	}

	return ifaces;
}

function count_proc_pids() {
	let entries = lsdir('/proc');
	if (!entries)
		return 0;
	let count = 0;
	for (let e in entries) {
		if (match(e, /^[0-9]+$/))
			count++;
	}
	return count;
}

function read_processes() {
	let stat = read_proc_stat();
	let total_ticks = 0;
	if (stat.total) {
		total_ticks = stat.total.user + stat.total.nice + stat.total.system
			+ stat.total.idle + stat.total.iowait + stat.total.irq
			+ stat.total.softirq + stat.total.steal;
	}

	let mem = read_meminfo();
	let entries = lsdir('/proc');
	let procs = [];
	let total_threads = 0;

	if (!entries) {
		return {
			total_cpu_ticks: total_ticks,
			core_count: length(stat.cores) || 1,
			mem_total_kb: mem.total_kb,
			procs_total: 0,
			threads_total: 0,
			processes: procs
		};
	}

	for (let e in entries) {
		if (!match(e, /^[0-9]+$/))
			continue;
		let pdir = '/proc/' + e;
		let pstat = readfile(pdir + '/stat');
		if (!pstat)
			continue;

		// Greedy (.+) handles process names containing spaces or parentheses
		let m = match(trim(pstat), /^([0-9]+)[ \t]+\((.+)\)[ \t]+([^ \t]+)[ \t]+(.*)$/);
		if (!m)
			continue;

		let pid = safe_int(m[1]);
		let name = m[2];
		let state = m[3];
		let rest = split(m[4], /[ \t]+/);
		if (length(rest) < 21)
			continue;

		let ppid = safe_int(rest[0]);
		let utime = safe_int(rest[10]);
		let stime = safe_int(rest[11]);
		let threads = safe_int(rest[16]);
		let cpu_last = length(rest) > 35 ? safe_int(rest[35]) : 0;

		if (threads < 1)
			threads = 1;
		total_threads += threads;

		// Read Uid and VmRSS from /proc/<pid>/status (page-size independent!)
		let uid_str = '0';
		let rss_kb = 0;
		let status_txt = readfile(pdir + '/status');
		if (status_txt) {
			for (let sline in split(status_txt, '\n')) {
				let um = match(sline, /^Uid:[ \t]*([0-9]+)/);
				if (um)
					uid_str = um[1];
				let rm = match(sline, /^VmRSS:[ \t]*([0-9]+)/);
				if (rm)
					rss_kb = safe_int(rm[1]);
			}
		}

		let cmd_raw = readfile(pdir + '/cmdline', 512);
		let cmdline = '';
		let is_kernel = false;
		if (cmd_raw && length(cmd_raw) > 0) {
			let parts = [];
			for (let seg in split(cmd_raw, '\x00')) {
				if (length(seg) > 0)
					push(parts, seg);
			}
			cmdline = trim(join(' ', parts));
		}
		if (!length(cmdline)) {
			is_kernel = true;
			cmdline = '[' + name + ']';
		}

		push(procs, {
			pid: pid,
			ppid: ppid,
			name: name,
			cmdline: cmdline,
			user: get_username(uid_str),
			state: state,
			threads: threads,
			utime: utime,
			stime: stime,
			rss_kb: rss_kb,
			cpu_last: cpu_last,
			is_kernel: is_kernel
		});
	}

	let now = clock(true);
	let ts_ms = now ? (now[0] * 1000 + int(now[1] / 1000000)) : 0;

	return {
		timestamp_ms: ts_ms,
		total_cpu_ticks: total_ticks,
		core_count: length(stat.cores) || 1,
		mem_total_kb: mem.total_kb,
		procs_total: length(procs),
		threads_total: total_threads,
		processes: procs
	};
}

return {
	'luci.taskmanager': {
		stats: {
			call: function() {
				let now = clock(true);
				let ts_ms = now ? (now[0] * 1000 + int(now[1] / 1000000)) : 0;

				let stat = read_proc_stat();
				let core_count = length(stat.cores) || 1;
				let hw = get_static_hw_info();
				let freqs = read_cpu_frequencies(core_count);
				let temps = read_temperatures();
				let mem = read_meminfo();
				let net = read_network();

				// Uptime
				let uptime = 0;
				let up_txt = read_trimmed('/proc/uptime');
				if (up_txt) {
					let up_parts = split(up_txt, /[ \t]+/);
					if (length(up_parts) > 0)
						uptime = +up_parts[0];
				}

				// Loadavg + active/total scheduling entities (threads)
				let loadavg = [ 0, 0, 0 ];
				let threads_total = 0;
				let la_txt = read_trimmed('/proc/loadavg');
				if (la_txt) {
					let la = split(la_txt, /[ \t]+/);
					if (length(la) >= 4) {
						loadavg = [ +la[0], +la[1], +la[2] ];
						let ent = split(la[3], '/');
						if (length(ent) == 2)
							threads_total = safe_int(ent[1]);
					}
				}

				return {
					timestamp_ms: ts_ms,
					uptime: uptime,
					loadavg: loadavg,
					procs_running: stat.procs_running,
					procs_blocked: stat.procs_blocked,
					procs_total: count_proc_pids(),
					threads_total: threads_total,
					ctxt: stat.ctxt,
					intr: stat.intr,
					cpu_info: {
						model: hw.model,
						board: hw.board,
						arch: hw.arch,
						kernel: hw.kernel,
						hostname: hw.hostname,
						cores: core_count,
						freq_cur_khz: freqs.cur_khz,
						freq_max_khz: freqs.max_khz,
						per_core_freq_khz: freqs.per_core_khz,
						clusters: freqs.clusters,
						temps: temps
					},
					cpu: {
						total: stat.total,
						cores: stat.cores
					},
					memory: mem,
					network: net
				};
			}
		},

		processes: {
			call: function() {
				return read_processes();
			}
		},

		kill: {
			args: {
				pid: 0,
				signal: 15
			},
			call: function(req) {
				let pid = safe_int(req.args.pid);
				let sig = safe_int(req.args.signal);

				// Safety guard: never allow killing PID 0/1 (kernel / procd init)
				if (pid <= 1) {
					return {
						ok: false,
						error: 'Refusing to signal PID <= 1'
					};
				}

				// Whitelist allowed POSIX signals (HUP, KILL, TERM, CONT, STOP)
				if (sig != 1 && sig != 9 && sig != 15 && sig != 18 && sig != 19) {
					return {
						ok: false,
						error: 'Unsupported signal'
					};
				}

				let rc = system(sprintf('/bin/kill -%d %d', sig, pid));
				return {
					ok: (rc == 0),
					code: rc,
					pid: pid,
					signal: sig
				};
			}
		}
	}
};
