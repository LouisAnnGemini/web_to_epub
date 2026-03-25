import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import axios from "axios";
import * as cheerio from "cheerio";
import puppeteer from "puppeteer";
import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import epubGen from "epub-gen-memory";
import JSZip from "jszip";

const epub = (epubGen as any).default || epubGen;

async function fetchHtmlWithFallback(url: string): Promise<string> {
  try {
    const response = await axios.get(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.5",
      },
      timeout: 30000, // 30 seconds timeout
    });
    return response.data;
  } catch (axiosError: any) {
    console.warn(`[FETCH] Axios failed for ${url} (${axiosError.message}), falling back to Puppeteer...`);
    const browser = await puppeteer.launch({
      args: [
        "--no-sandbox", 
        "--disable-setuid-sandbox", 
        "--disable-dev-shm-usage", 
        "--disable-gpu",
        "--single-process",
        "--no-zygote",
        "--disable-extensions"
      ],
      headless: true,
    });
    try {
      const page = await browser.newPage();
      await page.setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36");
      
      // Optimize memory by blocking media
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        try {
          if (req.isInterceptResolutionHandled()) return;
          const resourceType = req.resourceType();
          if (['image', 'media', 'font', 'websocket', 'eventsource', 'manifest', 'other'].includes(resourceType)) {
            req.abort().catch(() => {});
          } else {
            req.continue().catch(() => {});
          }
        } catch (e) {}
      });

      await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
      return await page.content();
    } finally {
      await browser.close();
    }
  }
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());

  // API: Extract links from a URL
  app.post("/api/extract", async (req, res) => {
    const { url } = req.body;
    if (!url) {
      return res.status(400).json({ error: "URL is required" });
    }

    try {
      const html = await fetchHtmlWithFallback(url);

      const $ = cheerio.load(html);
      const links: { title: string; url: string }[] = [];

      $("a").each((_, element) => {
        const href = $(element).attr("href");
        const title = $(element).text().trim() || href;
        if (href && (href.startsWith("http") || href.startsWith("/"))) {
          try {
            const absoluteUrl = new URL(href, url).toString();
            // Filter out some common non-content links
            if (!absoluteUrl.includes("#") && !absoluteUrl.includes("javascript:") && !absoluteUrl.startsWith("mailto:")) {
              links.push({ title: title || absoluteUrl, url: absoluteUrl });
            }
          } catch (e) {
            // Ignore invalid URLs
          }
        }
      });

      // Remove duplicates
      const uniqueLinks = Array.from(new Set(links.map(l => l.url)))
        .map(u => links.find(l => l.url === u)!);

      res.json({ links: uniqueLinks });
    } catch (error: any) {
      console.error("Extraction error:", error.message);
      res.status(500).json({ error: "Failed to extract links: " + error.message });
    }
  });

  // API: Convert a URL to PDF
  app.get("/api/pdf", async (req, res) => {
    const { url } = req.query;
    if (!url || typeof url !== "string") {
      return res.status(400).json({ error: "URL is required" });
    }

    console.log(`\n[PDF] ==========================================`);
    console.log(`[PDF] Starting PDF generation for: ${url}`);
    
    let browser;
    try {
      console.log(`[PDF] Launching browser...`);
      browser = await puppeteer.launch({
        args: [
          "--no-sandbox", 
          "--disable-setuid-sandbox", 
          "--disable-dev-shm-usage", 
          "--disable-gpu",
          "--single-process",
          "--no-zygote",
          "--disable-extensions"
        ],
        headless: true,
      });
      console.log(`[PDF] Browser launched successfully.`);
      
      const page = await browser.newPage();
      console.log(`[PDF] New page created.`);

      // Optimize memory by blocking media and unnecessary resources
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        try {
          if (req.isInterceptResolutionHandled()) return;
          const resourceType = req.resourceType();
          // Block heavy resources that aren't strictly necessary for a text-based PDF
          if (['media', 'websocket', 'eventsource', 'manifest', 'other'].includes(resourceType)) {
            req.abort().catch(() => {});
          } else {
            req.continue().catch(() => {});
          }
        } catch (e) {
          // Ignore interception errors
        }
      });
      
      // Increase default timeouts
      page.setDefaultNavigationTimeout(60000);
      page.setDefaultTimeout(60000);

      console.log(`[PDF] Navigating to URL...`);
      try {
        // Use domcontentloaded to avoid hanging on tracking scripts
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
        // Wait a brief moment for client-side rendering to finish
        await new Promise(resolve => setTimeout(resolve, 3000));
        console.log(`[PDF] Navigation completed.`);
      } catch (navError: any) {
        console.warn(`[PDF] Navigation warning for ${url}:`, navError.message);
        // We continue because the page might be mostly loaded
      }
      
      console.log(`[PDF] Generating PDF buffer...`);
      const pdfBuffer = await page.pdf({
        format: "A4",
        printBackground: true,
        margin: { top: "1cm", right: "1cm", bottom: "1cm", left: "1cm" },
        timeout: 60000 // Increase PDF generation timeout
      });
      console.log(`[PDF] PDF buffer generated successfully (${pdfBuffer.length} bytes).`);

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="page.pdf"`);
      res.send(pdfBuffer);
      console.log(`[PDF] Response sent to client.`);
    } catch (error: any) {
      console.error("[PDF] Fatal error during PDF generation:", error);
      res.status(500).json({ 
        error: "Failed to generate PDF: " + error.message,
        details: error.stack || error.toString()
      });
    } finally {
      if (browser) {
        console.log(`[PDF] Closing browser...`);
        await browser.close();
        console.log(`[PDF] Browser closed.`);
      }
      console.log(`[PDF] ==========================================\n`);
    }
  });

  // In-memory job queue for EPUB generation
  const epubJobs = new Map();

  // Cleanup old jobs every hour to prevent memory leaks
  setInterval(() => {
    const now = Date.now();
    for (const [jobId, job] of epubJobs.entries()) {
      // If job is older than 1 hour (assuming jobId starts with timestamp)
      const jobTimestamp = parseInt(jobId.substring(0, 13), 10);
      if (now - jobTimestamp > 60 * 60 * 1000) {
        epubJobs.delete(jobId);
        console.log(`[EPUB] Cleaned up old job ${jobId}`);
      }
    }
  }, 10 * 60 * 1000); // Check every 10 minutes

  // API: Start EPUB Generation Job
  app.post("/api/epub/start", async (req, res) => {
    const { mainUrl, title, links, chunkSize } = req.body;
    if (!links || !Array.isArray(links) || links.length === 0) {
      return res.status(400).json({ error: "Links are required" });
    }

    const parsedChunkSize = parseInt(chunkSize, 10) || 0;
    const numChunks = parsedChunkSize > 0 ? Math.ceil(links.length / parsedChunkSize) : 1;
    const jobId = Date.now().toString() + Math.random().toString(36).substring(2);
    const totalSteps = (mainUrl ? 1 : 0) + links.length + numChunks; // +numChunks for final epub generation(s)

    epubJobs.set(jobId, {
      status: 'processing',
      progress: 0,
      total: totalSteps,
      current: 0,
      message: 'Initializing...',
      buffer: null,
      isZip: numChunks > 1,
      error: null
    });

    res.json({ jobId });

    // Run in background
    (async () => {
      const job = epubJobs.get(jobId);
      console.log(`\n[EPUB] ==========================================`);
      console.log(`[EPUB] Job ${jobId} started for ${links.length} chapters`);

      try {
        const chapters = [];
        const userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36";

        // Add main interface as the first chapter (Index)
        if (mainUrl) {
          job.message = `Fetching main index...`;
          try {
            console.log(`[EPUB] Fetching main index: ${mainUrl}`);
            const html = await fetchHtmlWithFallback(mainUrl);
            const doc = new JSDOM(html, { url: mainUrl });
            const reader = new Readability(doc.window.document);
            const article = reader.parse();
            chapters.push({
              title: "Index / Main Interface",
              content: article ? article.content : html
            });
          } catch (e: any) {
            console.warn(`[EPUB] Failed to fetch main index:`, e.message);
          }
          job.current++;
          job.progress = Math.round((job.current / job.total) * 100);
        }

        // Fetch all sub-links
        for (let i = 0; i < links.length; i++) {
          const link = links[i];
          job.message = `Fetching chapter ${i + 1}/${links.length}: ${link.title || link.url}`;
          console.log(`[EPUB] Fetching chapter ${i + 1}/${links.length}: ${link.url}`);
          try {
            const html = await fetchHtmlWithFallback(link.url);
            const doc = new JSDOM(html, { url: link.url });
            const reader = new Readability(doc.window.document);
            const article = reader.parse();

            chapters.push({
              title: link.title || `Chapter ${i + 1}`,
              content: article ? article.content : html
            });
          } catch (err: any) {
            console.warn(`[EPUB] Failed to fetch ${link.url}:`, err.message);
            chapters.push({
              title: link.title || `Chapter ${i + 1}`,
              content: `<p>Failed to load content from <a href="${link.url}">${link.url}</a>.</p><p>Error: ${err.message}</p>`
            });
          }
          job.current++;
          job.progress = Math.round((job.current / job.total) * 100);
        }

        job.message = `Generating EPUB file(s)...`;
        console.log(`[EPUB] Generating EPUB buffer(s)...`);
        
        const epubOptions = {
          title: title || "Web Export",
          author: "Batch Web Downloader",
          ignoreFailedDownloads: true,
          fetchTimeout: 60000,
          retryTimes: 3,
          batchSize: 50
        };

        if (parsedChunkSize > 0 && chapters.length > parsedChunkSize) {
          const zip = new JSZip();
          let chunkIndex = 1;
          
          for (let i = 0; i < chapters.length; i += parsedChunkSize) {
            const chunk = chapters.slice(i, i + parsedChunkSize);
            job.message = `Generating EPUB part ${chunkIndex}/${numChunks}...`;
            console.log(`[EPUB] Generating part ${chunkIndex}/${numChunks}...`);
            
            // @ts-ignore
            const epubBuffer = await epub({
              ...epubOptions,
              title: `${epubOptions.title} (Part ${chunkIndex})`
            }, chunk);
            
            zip.file(`${epubOptions.title.replace(/[^a-z0-9]/gi, "_").toLowerCase()}_part${chunkIndex}.epub`, epubBuffer);
            chunkIndex++;
            job.current++;
            job.progress = Math.round((job.current / job.total) * 100);
          }
          
          job.message = `Zipping files...`;
          const zipBuffer = await zip.generateAsync({ type: "nodebuffer" });
          job.buffer = zipBuffer;
          console.log(`[EPUB] Job ${jobId} completed successfully (${zipBuffer.length} bytes, ZIP).`);
        } else {
          // @ts-ignore
          const epubBuffer = await epub(epubOptions, chapters);
          job.buffer = epubBuffer;
          job.current++;
          job.progress = Math.round((job.current / job.total) * 100);
          console.log(`[EPUB] Job ${jobId} completed successfully (${epubBuffer.length} bytes).`);
        }

        job.status = 'completed';
        job.progress = 100;
        job.message = 'EPUB generated successfully!';

      } catch (error: any) {
        console.error("[EPUB] Fatal error:", error);
        job.status = 'error';
        job.error = error.message;
        job.message = `Error: ${error.message}`;
      } finally {
        console.log(`[EPUB] ==========================================\n`);
      }
    })();
  });

  // API: Get EPUB Job Progress
  app.get("/api/epub/progress/:jobId", (req, res) => {
    const job = epubJobs.get(req.params.jobId);
    if (!job) return res.status(404).json({ error: "Job not found" });
    res.json({
      status: job.status,
      progress: job.progress,
      message: job.message,
      error: job.error
    });
  });

  // API: Download EPUB File
  app.get("/api/epub/download/:jobId", (req, res) => {
    const job = epubJobs.get(req.params.jobId);
    if (!job || job.status !== 'completed' || !job.buffer) {
      return res.status(400).send("File not ready or job not found");
    }
    
    if (job.isZip) {
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="export_${req.params.jobId}.zip"`);
    } else {
      res.setHeader("Content-Type", "application/epub+zip");
      res.setHeader("Content-Disposition", `attachment; filename="export_${req.params.jobId}.epub"`);
    }
    
    res.send(job.buffer);
    
    // Clean up memory after download
    setTimeout(() => epubJobs.delete(req.params.jobId), 60000);
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
