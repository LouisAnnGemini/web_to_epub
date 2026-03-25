import React, { useState } from "react";
import { Search, Download, Check, X, Loader2, FileText, ExternalLink, List, Trash2, Book } from "lucide-react";
import { motion, AnimatePresence } from "motion/react";

interface LinkItem {
  title: string;
  url: string;
  selected: boolean;
  status: "idle" | "loading" | "success" | "error";
  errorMessage?: string;
}

export default function App() {
  const [url, setUrl] = useState("");
  const [links, setLinks] = useState<LinkItem[]>([]);
  const [isScanning, setIsScanning] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [isGeneratingEpub, setIsGeneratingEpub] = useState(false);
  const [chunkSize, setChunkSize] = useState<number>(0);
  const [epubJob, setEpubJob] = useState<{ progress: number, message: string, status: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleScan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!url) return;

    setIsScanning(true);
    setError(null);
    setLinks([]);

    try {
      const response = await fetch("/api/extract", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });

      const text = await response.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch (e) {
        throw new Error(`Server Error (${response.status}): ${text.substring(0, 100)}...`);
      }

      if (!response.ok) throw new Error(data.error || "Failed to scan URL");

      setLinks(data.links.map((l: any) => ({ ...l, selected: true, status: "idle" })));
    } catch (err: any) {
      setError(err.message);
    } finally {
      setIsScanning(false);
    }
  };

  const toggleLink = (index: number) => {
    const newLinks = [...links];
    newLinks[index].selected = !newLinks[index].selected;
    setLinks(newLinks);
  };

  const toggleAll = (selected: boolean) => {
    setLinks(links.map(l => ({ ...l, selected })));
  };

  const downloadPdf = async (link: LinkItem, index: number) => {
    const newLinks = [...links];
    newLinks[index].status = "loading";
    newLinks[index].errorMessage = undefined;
    setLinks([...newLinks]);

    try {
      const response = await fetch(`/api/pdf?url=${encodeURIComponent(link.url)}`);
      if (!response.ok) {
        let errorMsg = `Failed to generate PDF (${response.status})`;
        try {
          const text = await response.text();
          try {
            const errData = JSON.parse(text);
            errorMsg = errData.details || errData.error || errorMsg;
          } catch (e) {
            // Not JSON, probably a server crash or gateway error
            errorMsg = `Server Error ${response.status}: ${text.substring(0, 150)}...`;
          }
        } catch (e) {}
        throw new Error(errorMsg);
      }

      const blob = await response.blob();
      const downloadUrl = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = downloadUrl;
      a.download = `${link.title.replace(/[^a-z0-9]/gi, "_").toLowerCase()}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(downloadUrl);

      newLinks[index].status = "success";
      setLinks([...newLinks]);
    } catch (err: any) {
      console.error(`Error downloading ${link.url}:`, err);
      newLinks[index].status = "error";
      newLinks[index].errorMessage = err.message;
      setLinks([...newLinks]);
    }
  };

  const handleBatchDownload = async () => {
    const selectedLinks = links.filter(l => l.selected && l.status !== "success");
    if (selectedLinks.length === 0) return;

    setIsDownloading(true);
    
    // Process in sequence to avoid overwhelming the server
    for (let i = 0; i < links.length; i++) {
      if (links[i].selected && links[i].status !== "success") {
        await downloadPdf(links[i], i);
      }
    }

    setIsDownloading(false);
  };

  const downloadEpub = async () => {
    const selectedLinks = links.filter((l) => l.selected);
    if (selectedLinks.length === 0) return;

    setIsGeneratingEpub(true);
    setEpubJob({ progress: 0, message: "Starting...", status: "processing" });

    try {
      const response = await fetch("/api/epub/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mainUrl: url,
          title: "Web Export",
          links: selectedLinks,
          chunkSize: chunkSize,
        }),
      });

      if (!response.ok) {
        let errorMsg = `Failed to start EPUB generation (${response.status})`;
        try {
          const text = await response.text();
          const errData = JSON.parse(text);
          errorMsg = errData.details || errData.error || errorMsg;
        } catch (e) {
          errorMsg = `Server Error ${response.status}`;
        }
        throw new Error(errorMsg);
      }

      const text = await response.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch (e) {
        throw new Error(`Server Error (${response.status}): ${text.substring(0, 100)}...`);
      }
      const { jobId } = data;

      let consecutiveErrors = 0;
      // Poll for progress
      const interval = setInterval(async () => {
        try {
          const res = await fetch(`/api/epub/progress/${jobId}`);
          if (!res.ok) {
            if (res.status === 404) {
              throw new Error("Job not found. The server might have restarted.");
            }
            throw new Error(`Failed to fetch progress (${res.status})`);
          }
          
          const text = await res.text();
          let data;
          try {
            data = JSON.parse(text);
          } catch (e) {
            throw new Error(`Invalid response from server: ${text.substring(0, 100)}...`);
          }
          
          consecutiveErrors = 0; // reset on success

          setEpubJob({ progress: data.progress, message: data.message, status: data.status });

          if (data.status === 'completed') {
            clearInterval(interval);
            // Trigger download
            window.location.href = `/api/epub/download/${jobId}`;
            setTimeout(() => {
              setIsGeneratingEpub(false);
              setEpubJob(null);
            }, 3000);
          } else if (data.status === 'error') {
            clearInterval(interval);
            setEpubJob({ progress: data.progress, message: `Error: ${data.error}`, status: 'error' });
            setIsGeneratingEpub(false);
          }
        } catch (e: any) {
          console.error("Polling error", e);
          consecutiveErrors++;
          if (consecutiveErrors >= 5 || e.message.includes("Job not found")) {
            clearInterval(interval);
            setEpubJob({ progress: 0, message: `Error: ${e.message}`, status: 'error' });
            setIsGeneratingEpub(false);
          }
        }
      }, 1000);

    } catch (err: any) {
      console.error("EPUB Error:", err);
      setEpubJob({ progress: 0, message: `Error: ${err.message}`, status: 'error' });
      setIsGeneratingEpub(false);
    }
  };

  const clearLinks = () => {
    setLinks([]);
    setUrl("");
    setError(null);
  };

  return (
    <div className="min-h-screen bg-[#F5F5F5] text-[#1A1A1A] font-sans p-4 md:p-8">
      <div className="max-w-4xl mx-auto">
        {/* Header */}
        <header className="mb-12 text-center">
          <motion.div 
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            className="inline-flex items-center gap-2 px-3 py-1 bg-white border border-black/10 rounded-full text-[11px] uppercase tracking-wider font-semibold mb-4"
          >
            <FileText size={14} />
            Web to PDF Tool
          </motion.div>
          <h1 className="text-5xl md:text-7xl font-light tracking-tight mb-4">
            Batch <span className="italic font-serif">Downloader</span>
          </h1>
          <p className="text-black/50 max-w-lg mx-auto">
            Extract links from a directory page and convert them into high-quality PDF documents in one click.
          </p>
        </header>

        {/* Search Bar */}
        <div className="bg-white rounded-3xl shadow-sm border border-black/5 p-6 mb-8">
          <form onSubmit={handleScan} className="flex flex-col md:flex-row gap-4">
            <div className="relative flex-1">
              <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-black/30" size={20} />
              <input
                type="url"
                placeholder="Enter directory URL (e.g., https://example.com/docs)"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                className="w-full pl-12 pr-4 py-4 bg-[#F9F9F9] border-none rounded-2xl focus:ring-2 focus:ring-black/5 transition-all outline-none"
                required
              />
            </div>
            <button
              type="submit"
              disabled={isScanning}
              className="px-8 py-4 bg-black text-white rounded-2xl font-medium hover:bg-black/80 transition-all disabled:opacity-50 flex items-center justify-center gap-2 min-w-[140px]"
            >
              {isScanning ? <Loader2 className="animate-spin" size={20} /> : "Scan Page"}
            </button>
          </form>
          {error && (
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              className="mt-4 p-4 bg-red-50 text-red-600 rounded-xl text-sm flex items-center gap-2"
            >
              <X size={16} />
              {error}
            </motion.div>
          )}
        </div>

        {/* Results */}
        <AnimatePresence>
          {links.length > 0 && (
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 20 }}
              className="bg-white rounded-3xl shadow-sm border border-black/5 overflow-hidden"
            >
              <div className="p-6 border-b border-black/5 flex flex-col md:flex-row justify-between items-center gap-4 bg-[#FAFAFA]">
                <div className="flex items-center gap-4">
                  <div className="flex items-center gap-2">
                    <button 
                      onClick={() => toggleAll(true)}
                      className="text-[11px] uppercase tracking-wider font-bold text-black/40 hover:text-black"
                    >
                      Select All
                    </button>
                    <span className="text-black/10">|</span>
                    <button 
                      onClick={() => toggleAll(false)}
                      className="text-[11px] uppercase tracking-wider font-bold text-black/40 hover:text-black"
                    >
                      Deselect All
                    </button>
                  </div>
                  <span className="text-sm font-medium text-black/60">
                    {links.filter(l => l.selected).length} selected
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <select
                    value={chunkSize}
                    onChange={(e) => setChunkSize(Number(e.target.value))}
                    className="px-3 py-3 bg-white border border-black/10 rounded-xl text-sm font-medium outline-none focus:ring-2 focus:ring-black/5"
                    title="Items per EPUB"
                  >
                    <option value={0}>All in one EPUB</option>
                    <option value={10}>10 items / EPUB</option>
                    <option value={20}>20 items / EPUB</option>
                    <option value={50}>50 items / EPUB</option>
                    <option value={100}>100 items / EPUB</option>
                  </select>
                  <button
                    onClick={clearLinks}
                    className="p-2 text-black/30 hover:text-red-500 transition-colors"
                    title="Clear results"
                  >
                    <Trash2 size={20} />
                  </button>
                  <button
                    onClick={handleBatchDownload}
                    disabled={isDownloading || links.filter(l => l.selected).length === 0}
                    className="px-6 py-3 bg-black text-white rounded-xl font-medium hover:bg-black/80 transition-all disabled:opacity-50 flex items-center gap-2"
                  >
                    {isDownloading ? <Loader2 className="animate-spin" size={18} /> : <Download size={18} />}
                    Download PDFs
                  </button>
                  <button
                    onClick={downloadEpub}
                    disabled={isGeneratingEpub || links.filter(l => l.selected).length === 0}
                    className="px-6 py-3 bg-indigo-600 text-white rounded-xl font-medium hover:bg-indigo-700 transition-all disabled:opacity-50 flex items-center gap-2"
                  >
                    {isGeneratingEpub ? <Loader2 className="animate-spin" size={18} /> : <Book size={18} />}
                    Export EPUB
                  </button>
                </div>
              </div>
              
              {epubJob && (
                <div className="px-6 py-4 bg-indigo-50 border-b border-indigo-100">
                  <div className="flex justify-between items-center text-sm font-medium text-indigo-800 mb-2">
                    <div className="flex items-center gap-2">
                      {epubJob.status === 'processing' && <Loader2 className="animate-spin" size={14} />}
                      {epubJob.status === 'completed' && <Check size={14} className="text-green-600" />}
                      {epubJob.status === 'error' && <X size={14} className="text-red-600" />}
                      <span className={epubJob.status === 'error' ? 'text-red-600' : ''}>{epubJob.message}</span>
                    </div>
                    <span>{epubJob.progress}%</span>
                  </div>
                  <div className="w-full bg-indigo-200/50 rounded-full h-2 overflow-hidden">
                    <div
                      className={`h-2 rounded-full transition-all duration-500 ease-out ${
                        epubJob.status === 'error' ? 'bg-red-500' : 
                        epubJob.status === 'completed' ? 'bg-green-500' : 'bg-indigo-600'
                      }`}
                      style={{ width: `${epubJob.progress}%` }}
                    ></div>
                  </div>
                </div>
              )}

              <div className="max-h-[500px] overflow-y-auto">
                {links.map((link, index) => (
                  <div 
                    key={index}
                    className={`group flex items-center gap-4 p-4 border-b border-black/5 hover:bg-[#F9F9F9] transition-colors ${!link.selected ? 'opacity-60' : ''}`}
                  >
                    <button 
                      onClick={() => toggleLink(index)}
                      className={`w-6 h-6 rounded-md border flex items-center justify-center transition-all ${
                        link.selected ? 'bg-black border-black text-white' : 'border-black/20 bg-white'
                      }`}
                    >
                      {link.selected && <Check size={14} />}
                    </button>
                    
                    <div className="flex-1 min-w-0">
                      <h3 className="font-medium text-sm truncate pr-4">{link.title}</h3>
                      <p className="text-xs text-black/40 truncate">{link.url}</p>
                    </div>

                    <div className="flex items-center gap-3">
                      <a 
                        href={link.url} 
                        target="_blank" 
                        rel="noopener noreferrer"
                        className="p-2 text-black/20 hover:text-black transition-colors"
                      >
                        <ExternalLink size={16} />
                      </a>
                      
                      <div className="w-32 flex justify-end">
                        {link.status === "loading" && (
                          <div className="flex items-center gap-2 text-xs text-black/40">
                            <Loader2 className="animate-spin" size={14} />
                            <span>Processing</span>
                          </div>
                        )}
                        {link.status === "success" && (
                          <div className="flex items-center gap-2 text-xs text-green-600">
                            <Check size={14} />
                            <span>Done</span>
                          </div>
                        )}
                        {link.status === "error" && (
                          <div className="flex flex-col items-end gap-1">
                            <div className="flex items-center gap-2 text-xs text-red-500">
                              <X size={14} />
                              <span>Failed</span>
                            </div>
                            {link.errorMessage && (
                              <span className="text-[10px] text-red-400 max-w-[120px] truncate" title={link.errorMessage}>
                                {link.errorMessage}
                              </span>
                            )}
                          </div>
                        )}
                        {link.status === "idle" && (
                          <button 
                            onClick={() => downloadPdf(link, index)}
                            className="text-[10px] uppercase tracking-widest font-bold text-black/30 hover:text-black opacity-0 group-hover:opacity-100 transition-all"
                          >
                            PDF
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Empty State */}
        {!links.length && !isScanning && (
          <motion.div 
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            className="text-center py-20"
          >
            <div className="w-16 h-16 bg-white rounded-2xl shadow-sm border border-black/5 flex items-center justify-center mx-auto mb-6 text-black/20">
              <List size={32} />
            </div>
            <h2 className="text-xl font-medium mb-2">No links scanned yet</h2>
            <p className="text-black/40 text-sm">Enter a URL above to start extracting content.</p>
          </motion.div>
        )}
      </div>

      {/* Footer */}
      <footer className="mt-20 text-center text-[10px] uppercase tracking-[0.2em] text-black/30">
        Built with precision &bull; {new Date().getFullYear()}
      </footer>
    </div>
  );
}
