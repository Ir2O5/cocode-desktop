using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Windows.Data.Pdf;
using Windows.Foundation;
using Windows.Globalization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage.Streams;

internal static class OfficePdfWindows
{
    private sealed class PageResult
    {
        public uint page;
        public string text = "";
        public string error = "";
        public uint bytes;
    }

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll")]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);

    private static Task<T> Await<T>(IAsyncOperation<T> operation)
    {
        var completion = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
        operation.Completed = (result, status) => {
            try { completion.SetResult(result.GetResults()); }
            catch (Exception error) { completion.SetException(error); }
        };
        return completion.Task;
    }

    private static Task Await(IAsyncAction action)
    {
        var completion = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        action.Completed = (result, status) => {
            try { result.GetResults(); completion.SetResult(true); }
            catch (Exception error) { completion.SetException(error); }
        };
        return completion.Task;
    }

    private static OcrEngine CreateEngine(string languages)
    {
        if (String.IsNullOrEmpty(languages))
        {
            OcrEngine preferred = OcrEngine.TryCreateFromUserProfileLanguages();
            if (preferred != null) return preferred;
        }
        else
        {
            foreach (string tag in languages.Split(','))
            {
                OcrEngine engine = OcrEngine.TryCreateFromLanguage(new Language(tag.Trim()));
                if (engine != null) return engine;
            }
        }
        throw new InvalidOperationException(
            "No Windows OCR engine is available for the requested language. Check the OCR language packs in Windows Settings.");
    }

    private static async Task<List<string>> Recognize(IRandomAccessStream stream, OcrEngine engine)
    {
        BitmapDecoder decoder = await Await(BitmapDecoder.CreateAsync(stream));
        using (SoftwareBitmap bitmap = await Await(decoder.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Ignore)))
        {
            OcrResult result = await Await(engine.RecognizeAsync(bitmap));
            var lines = new List<string>();
            foreach (OcrLine line in result.Lines)
                lines.Add(line.Text);
            return lines;
        }
    }

    private static async Task ReadInput(string file, IRandomAccessStream source)
    {
        // Open the source directly under the inherited filesystem token.
        // StorageFile activation can depend on the Windows storage broker.
        using (FileStream fileStream = File.OpenRead(file))
        using (var writer = new DataWriter(source.GetOutputStreamAt(0)))
        {
            var bytes = new byte[256 * 1024];
            int count;
            while ((count = fileStream.Read(bytes, 0, bytes.Length)) != 0)
            {
                if (count == bytes.Length) writer.WriteBytes(bytes);
                else
                {
                    var remainder = new byte[count];
                    System.Buffer.BlockCopy(bytes, 0, remainder, 0, count);
                    writer.WriteBytes(remainder);
                }
                if (await Await(writer.StoreAsync()) != count) throw new EndOfStreamException("Incomplete input");
            }
            await Await(writer.FlushAsync());
        }
        source.Seek(0);
    }

    private static async Task<List<string>> ReadImage(string file, string languages)
    {
        using (var source = new InMemoryRandomAccessStream())
        {
            await ReadInput(file, source);
            return await Recognize(source, CreateEngine(languages));
        }
    }

    private static async Task<List<PageResult>> ReadPdf(string file, string selection, string output, string languages)
    {
        using (var source = new InMemoryRandomAccessStream())
        {
            await ReadInput(file, source);
            PdfDocument document = await Await(PdfDocument.LoadFromStreamAsync(source));
            return await ReadPages(document, selection, output, languages);
        }
    }

    private static async Task<List<PageResult>> ReadPages(PdfDocument document, string selection, string output, string languages)
    {
        OcrEngine engine = output == null ? CreateEngine(languages) : null;
        double limit = Math.Min(3000.0, OcrEngine.MaxImageDimension);
        var rows = new List<PageResult>();
        foreach (string value in selection.Split(','))
        {
            uint number = UInt32.Parse(value, CultureInfo.InvariantCulture);
            if (number == 0 || number > document.PageCount) throw new ArgumentException("PDF page out of range: " + number);
            var row = new PageResult { page = number };
            try
            {
                using (PdfPage page = document.GetPage(number - 1))
                using (var stream = new InMemoryRandomAccessStream())
                {
                    var size = page.Size;
                    double scale = Math.Min(300.0 / 96, limit / Math.Max(size.Width, size.Height));
                    await Await(page.RenderToStreamAsync(stream, new PdfPageRenderOptions {
                        DestinationWidth = (uint)Math.Max(1.0, Math.Floor(size.Width * scale)),
                        DestinationHeight = (uint)Math.Max(1.0, Math.Floor(size.Height * scale)),
                        BitmapEncoderId = BitmapEncoder.PngEncoderId
                    }));
                    stream.Seek(0);
                    if (engine != null)
                    {
                        row.text = String.Join("\n", await Recognize(stream, engine));
                    }
                    else
                    {
                        string name = Path.Combine(output, "page-" + number + ".png");
                        using (var reader = new DataReader(stream.GetInputStreamAt(0)))
                        {
                            uint length = checked((uint)stream.Size);
                            if (await Await(reader.LoadAsync(length)) != length) throw new EndOfStreamException("Incomplete page image");
                            var bytes = new byte[length];
                            reader.ReadBytes(bytes);
                            using (FileStream write = File.Open(name, FileMode.CreateNew, FileAccess.Write))
                                write.Write(bytes, 0, bytes.Length);
                            row.bytes = length;
                        }
                    }
                }
            }
            catch (Exception error)
            {
                if (output != null) throw;
                row.text = "";
                row.error = error.Message;
            }
            rows.Add(row);
        }
        return rows;
    }

    private static int Finish(int exitCode)
    {
        Console.Out.Flush();
        Console.Error.Flush();
        // WinRT can fault in DLL teardown even after disposal on ARM64.
        // This worker owns no work beyond the committed and flushed results.
        TerminateProcess(GetCurrentProcess(), (uint)exitCode);
        return exitCode;
    }

    [MTAThread]
    private static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        try
        {
            if (args.Length >= 2 && (args[1] == "image-text" || args[1] == "image-json"))
            {
                if (args.Length > 3) throw new ArgumentException("Usage: office-pdf-windows <image> <image-text|image-json> [language]");
                List<string> lines = ReadImage(args[0], args.Length == 3 ? args[2] : null).GetAwaiter().GetResult();
                if (args[1] == "image-json")
                {
                    var imageRows = lines.ConvertAll(text => new { text = text });
                    Console.WriteLine(new JavaScriptSerializer().Serialize(imageRows));
                }
                else foreach (string line in lines) Console.WriteLine(line);
                return Finish(0);
            }

            string mode = args.Length >= 3 ? args[2] : "";
            bool images = mode == "images" || mode == "images-plain";
            bool plain = mode == "ocr-plain" || mode == "images-plain";
            if (args.Length < 3 || args.Length > 4 ||
                (images ? args.Length != 4 : mode != "ocr" && mode != "ocr-plain"))
                throw new ArgumentException("Usage: office-pdf-windows <input.pdf> <pages> <ocr|images> <language|output-dir>");
            string option = args.Length == 4 ? args[3] : null;
            List<PageResult> rows = ReadPdf(args[0], args[1], images ? option : null, option).GetAwaiter().GetResult();
            int exitCode = 0;
            if (!plain)
            {
                var serializer = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
                Console.WriteLine(serializer.Serialize(new { complete = true, rows = rows }));
            }
            else if (!images)
            {
                bool hasText = false;
                foreach (PageResult row in rows)
                {
                    Console.WriteLine("--- 第 {0} 页 ---", row.page);
                    if (String.IsNullOrWhiteSpace(row.text))
                    {
                        Console.WriteLine("[未提取到文字；可用 office pdf images 核对原页]");
                        if (!String.IsNullOrEmpty(row.error)) Console.Error.WriteLine("第 {0} 页 OCR 失败：{1}", row.page, row.error);
                    }
                    else
                    {
                        hasText = true;
                        Console.WriteLine("[OCR，仅供参考；公式和图表请核对原页]");
                        Console.WriteLine(row.text);
                    }
                    Console.WriteLine();
                }
                if (!hasText) exitCode = 1;
            }
            return Finish(exitCode);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }
}
