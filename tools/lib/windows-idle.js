// Windows Script Host (JScript). Query only the nominated engine and its
// immediate helpers. No command lines or process details are returned.
(function () {
  var args = WScript.Arguments;
  var engineId = Number(args.Item(0));
  var owner = Number(args.Item(1));
  var engine = args.Item(2).toLowerCase();
  var app = args.Item(3).toLowerCase();
  var browser = args.Item(4).toLowerCase();
  var plugin = args.Item(5).toLowerCase();
  var system = args.Item(6).toLowerCase();
  if (!(engineId > 1 && owner > 0)) return;
  var wmi = GetObject('winmgmts:root\\cimv2');
  var rows = wmi.ExecQuery('SELECT ProcessId,ParentProcessId,ExecutablePath,CommandLine FROM Win32_Process WHERE ProcessId=' + engineId + ' OR ParentProcessId=' + engineId);
  var owned = false;
  for (var it = new Enumerator(rows); !it.atEnd(); it.moveNext()) {
    var process = it.item();
    if (!process.ExecutablePath) return;
    var exe = String(process.ExecutablePath).toLowerCase();
    if (Number(process.ProcessId) === engineId) {
      if (owned || Number(process.ParentProcessId) !== owner || exe !== engine) return;
      owned = true;
      continue;
    }
    if (exe !== system + '\\system32\\conhost.exe' && exe !== system + '\\syswow64\\conhost.exe') {
      if (exe !== app || !process.CommandLine) return;
      var pair = /^\s*(?:"[^"]+"|\S+)\s+(?:"([^"]+)"|(\S+))\s*$/.exec(String(process.CommandLine));
      if (!pair) return;
      var script = (pair[1] || pair[2]).toLowerCase();
      if (script !== browser && script !== plugin) return;
    }
    // A console host or a built-in bridge is safe only as a leaf.
    if (wmi.ExecQuery('SELECT ProcessId FROM Win32_Process WHERE ParentProcessId=' + Number(process.ProcessId)).Count !== 0) return;
  }
  if (owned) WScript.StdOut.Write('idle');
})();
