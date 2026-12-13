import { useEffect, useState } from 'react';
import JSZip from 'jszip';
import { Download, Copy, Check, FileCode } from 'lucide-react';
import type { PythonBotFile } from '../types';
import { apiFetch } from '../utils/apiFetch';

export function PythonBotView() {
  const [files, setFiles] = useState<PythonBotFile[]>([]);
  const [selectedName, setSelectedName] = useState<string>('main.py');
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);
  const [zipping, setZipping] = useState(false);

  useEffect(() => {
    let active = true;
    apiFetch('/api/python-bot/files')
      .then((res) => res.json())
      .then((data: { files?: PythonBotFile[] }) => {
        if (!active) return;
        const list = data.files || [];
        setFiles(list);
        if (list.length > 0) setSelectedName(list[0].name);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const currentFile = files.find((f) => f.name === selectedName) || files[0];

  const handleCopyFile = async () => {
    if (!currentFile) return;
    await navigator.clipboard.writeText(currentFile.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleDownloadZip = async () => {
    if (files.length === 0) return;
    setZipping(true);
    try {
      const zip = new JSZip();
      const folder = zip.folder('flimfybox-python-bot');
      for (const f of files) {
        folder?.file(f.name, f.content);
      }
      const blob = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'flimfybox-24x7-python-bot.zip';
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setZipping(false);
    }
  };

  return (
    <div className="space-y-8">
      <section className="flex flex-col gap-4 border-b border-zinc-200 pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-zinc-950">
            24/7 Zero-Cost Python Bot Suite
          </h2>
          <p className="mt-1 text-sm text-zinc-600">
            Production Python codebase using <span className="font-mono text-xs">python-telegram-bot</span>, Pillow posters, Groq + Gemini fallback, and RSS/t.me/s scouting at ₹0/month.
          </p>
        </div>

        <button
          type="button"
          disabled={zipping || files.length === 0}
          onClick={handleDownloadZip}
          className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-rose-700 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Download className="h-4 w-4" />
          {zipping ? 'Packaging ZIP...' : 'Download Complete Python Bot (.zip)'}
        </button>
      </section>

      {loading ? (
        <div className="rounded-xl border border-zinc-200 bg-white p-8 text-sm text-zinc-500">
          Loading Python bot files...
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
          {/* File Tree List */}
          <div className="rounded-xl border border-zinc-200 bg-white divide-y divide-zinc-100 xl:col-span-4 h-fit">
            {files.map((file) => {
              const active = file.name === currentFile?.name;
              return (
                <button
                  key={file.name}
                  type="button"
                  onClick={() => setSelectedName(file.name)}
                  className={`flex w-full items-start justify-between gap-3 px-4 py-3.5 text-left transition-colors cursor-pointer ${
                    active ? 'bg-zinc-950 text-white' : 'hover:bg-zinc-50 text-zinc-900'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <FileCode className={`h-3.5 w-3.5 shrink-0 ${active ? 'text-rose-400' : 'text-zinc-400'}`} />
                      <span className="font-mono text-xs font-semibold truncate">{file.name}</span>
                    </div>
                    <p
                      className={`mt-1 text-xs leading-snug ${
                        active ? 'text-zinc-300' : 'text-zinc-500'
                      }`}
                    >
                      {file.role}
                    </p>
                  </div>
                  <span
                    className={`font-mono text-[11px] tabular-nums shrink-0 ${
                      active ? 'text-zinc-400' : 'text-zinc-400'
                    }`}
                  >
                    {file.lines}L
                  </span>
                </button>
              );
            })}
          </div>

          {/* Code Viewer */}
          <div className="overflow-hidden rounded-xl border border-zinc-200 bg-zinc-950 xl:col-span-8">
            <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3">
              <div className="flex items-center gap-2 text-xs text-zinc-300">
                <span className="font-mono font-semibold text-white">
                  python_bot/{currentFile?.name}
                </span>
                <span aria-hidden="true" className="text-zinc-600">·</span>
                <span className="font-mono text-zinc-400 tabular-nums">
                  {currentFile?.lines || 0} lines
                </span>
              </div>
              <button
                type="button"
                onClick={handleCopyFile}
                className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 whitespace-nowrap cursor-pointer"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? 'Copied' : 'Copy File'}
              </button>
            </div>
            <pre className="max-h-[620px] overflow-auto p-5 font-mono text-xs leading-relaxed text-zinc-200">
              <code>{currentFile?.content}</code>
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
