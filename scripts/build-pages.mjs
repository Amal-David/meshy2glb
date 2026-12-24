// Writes the search pages in convert/ and sitemap.xml. Run it after changing a page below and
// commit the result; tests/unit/pages.test.mjs fails when the two differ.
import { mkdir, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const SITE = 'https://amal-david.github.io/meshy2glb/', root = new URL('../', import.meta.url);
const GUIDE = 'https://github.com/Amal-David/meshy2glb/blob/main/docs/GUIDE.md';
// format: what the button preselects under Export.
export const PAGES = [
  {
    slug: 'open-meshy-file', link: 'Open a .meshy file', title: 'How to open a .meshy file', format: 'glb', button: 'Open a .meshy file',
    description: 'A .meshy file is an encrypted 3D model from Meshy. Open it in your browser without uploading it, then save it as GLB, STL, OBJ or 3MF.',
    intro: 'A <code>.meshy</code> file is a 3D model that Meshy’s website sends to its own viewer. It is a normal GLB inside, but the first 8 KB are encrypted and the geometry is compressed, so Blender and slicers cannot read it. This page’s app decodes it in your browser.',
    steps: ['Open the app and drop the <code>.meshy</code> file onto the page.', 'Turn the model with the mouse to check that it is the right one.', 'Under <b>Export</b>, choose a format and click <b>Export</b>. GLB keeps the most: textures, materials and animation.'],
    facts: [['Is .meshy the same as .mesh?', 'No. <code>.mesh</code> files come from other programs, such as Ogre, and this app does not open them.'], ['The app says “Unsupported .meshy version”', 'Only version 1 of the format is supported. Meshy can change it at any time; please <a href="https://github.com/Amal-David/meshy2glb/issues">open an issue</a>.'], ['Can I still use Meshy’s own download?', 'Yes. If Meshy offers you a GLB, STL or 3MF download for your model, use that. This helps when all you have is the <code>.meshy</code> file.']]
  },
  {
    slug: 'meshy-to-glb', link: '.meshy to GLB', title: 'Convert .meshy to GLB', format: 'glb', button: 'Convert .meshy to GLB',
    description: 'Convert .meshy files to GLB in your browser, one or many at once. Textures and materials are kept, and nothing is uploaded.',
    intro: 'GLB opens in Blender, Unity, Unreal, Godot and three.js. The app decrypts and decompresses the <code>.meshy</code> file and writes a plain GLB with standard geometry, so programs that report “no geometry” for compressed files can read it.',
    steps: ['Drop one or more <code>.meshy</code> files onto the app.', 'For one file, keep <b>GLB</b> selected under <b>Export</b> and click <b>Export</b>.', 'For several, choose <b>GLB</b> next to <b>Convert all to</b> and click <b>Convert all to a ZIP</b>.'],
    facts: [['Why is the GLB larger than the .meshy file?', 'The <code>.meshy</code> file is compressed. In one test, a 0.9 MB file became a 5.3 MB GLB. <b>Smaller GLB</b> brought it back to about 1 MB, but only programs that support meshopt, such as three.js and Babylon.js, can open that version.'], ['Are the textures kept?', 'Yes. The images inside the file are copied without being compressed again.'], ['Is there a size limit?', '256 MB per file.']]
  },
  {
    slug: 'meshy-to-stl', link: '.meshy to STL', title: 'Convert .meshy to STL for 3D printing', format: 'stl', button: 'Convert .meshy to STL',
    description: 'Turn a .meshy file into a print-ready STL: check and repair the mesh, set the height in millimeters and lay it flat on the bed. Runs in your browser.',
    intro: 'Generated models often have holes, loose pieces and a rounded underside. The app opens the <code>.meshy</code> file, shows those problems, and writes an STL in millimeters with Z up, resting on the bed.',
    steps: ['Drop the <code>.meshy</code> file onto the app and read the result under <b>Check and fix</b>.', 'If the mesh is not closed, click <b>Repair mesh</b>.', 'Under <b>Export</b>, choose <b>STL</b> and set <b>Height (mm)</b>.', 'Click <b>Auto-orient</b> to reduce overhangs, and <b>Cut flat base</b> if the underside is rounded.', 'Click <b>Export</b> and open the STL in your slicer.'],
    facts: [['Does STL keep the colors?', 'No, STL stores shape only. For color, see <a href="glb-to-color-3mf.html">GLB to color 3MF</a>, which works for <code>.meshy</code> files too.'], ['STL or 3MF?', 'STL does not record its unit, so some slicers ask or guess. <b>3MF</b> does, and opens at the size you set.'], ['The slicer is slow with my file', 'Lower the triangle count with <b>Reduce triangles</b> before exporting.']]
  },
  {
    slug: 'glb-to-color-3mf', link: 'GLB to color 3MF', title: 'Convert a textured GLB to a color 3MF', format: 'glb', button: 'Turn a texture into filament colors',
    description: 'Turn the texture of a GLB, OBJ or .meshy model into 2 to 16 filament colors and save a painted 3MF for Bambu Studio, OrcaSlicer or PrusaSlicer. Free, no upload.',
    intro: 'Many converters drop the texture or give the whole model one color. This app reads the texture, picks the filament colors that fit it best and paints them onto the surface, so the 3MF opens in your slicer already colored.',
    steps: ['Drop a textured GLB, glTF, OBJ, FBX or <code>.meshy</code> model onto the app.', 'Under <b>Texture to paint</b>, choose your printer and the number of <b>Colors</b>, then click <b>Generate paint</b>.', 'Click a color to change it to a filament you own, then <b>Apply edited palette</b>.', 'Under <b>Export</b>, choose <b>Painted 3MF</b>, pick your slicer and set <b>Height (mm)</b>.', 'Open the file in the slicer and assign a filament to each color.'],
    facts: [['Which slicers read the paint?', 'Bambu Studio, OrcaSlicer (also Snapmaker Orca) and PrusaSlicer 2. For Cura and Luban, export <b>3MF, one body per color</b> or <b>STL per color</b>.'], ['How large can the model be?', '500,000 triangles. Use <b>Reduce triangles</b> first for larger ones; the texture stays in place.'], ['Will small details survive?', 'Details smaller than the chosen resolution can disappear. Compare with <b>View original</b> before you export. This feature is experimental.']]
  },
  {
    slug: 'repair-ai-model-for-3d-printing', link: 'Repair an AI model for printing', title: 'Repair an AI-generated 3D model for printing', format: '3mf-plain', button: 'Check and repair a model',
    description: 'Find and fix holes, non-manifold edges and loose pieces in AI-generated GLB, OBJ or STL models, then check overhangs and thin walls. Free, in your browser.',
    intro: 'Models from image-to-3D generators usually look fine on screen and then fail in the slicer: the surface has holes, faces that meet badly, or hundreds of tiny loose pieces. The app finds these, marks them on the model and repairs the small ones.',
    steps: ['Drop the model onto the app. <b>Check and fix</b> says whether it is closed; <b>Show problems</b> marks where it is not.', 'Click <b>Repair mesh</b>. Raise <b>Small means under</b> if larger holes remain.', 'Set the print height under <b>Export</b>, with STL or 3MF chosen.', 'Click <b>Auto-orient</b>, then <b>Check for printing</b> to see overhangs and thin walls.', 'Export as <b>3MF</b> or <b>STL</b>.'],
    facts: [['What does a real repair look like?', 'A generated radio with 839,406 triangles had 3,446 open edges and 1,136 separate pieces. One click made it a closed mesh in about five seconds, with its texture kept.'], ['What can it not fix?', 'Holes larger than the size you set, a hole that runs across two meshes, and walls that are simply too thin. It says what is left.'], ['Does it change the shape?', 'It removes and fills small parts only, and <b>Undo all edits</b> returns to the model as opened.']]
  }
];

function renderPage(page) {
  const url = `${SITE}convert/${page.slug}.html`, others = PAGES.filter(other => other !== page);
  const data = { '@context': 'https://schema.org', '@type': 'WebPage', name: page.title, description: page.description, url, isPartOf: { '@type': 'WebApplication', name: 'meshy2glb', url: SITE, applicationCategory: 'MultimediaApplication', operatingSystem: 'Any', offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' } } };
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${page.title} | meshy2glb</title>
<meta name="description" content="${page.description}">
<meta name="theme-color" content="#111524">
<link rel="canonical" href="${url}">
<meta property="og:title" content="${page.title}"><meta property="og:description" content="${page.description}"><meta property="og:type" content="website"><meta property="og:url" content="${url}"><meta property="og:image" content="${SITE}docs/images/viewer.png">
<link rel="stylesheet" href="../src/style.css"><link rel="stylesheet" href="../src/article.css">
<script type="application/ld+json">${JSON.stringify(data)}</script>
</head>
<body class="article">
<header><a class="brand" href="../">meshy<span>2glb</span></a><nav aria-label="Main"><a href="../">Open the app</a><a href="https://github.com/Amal-David/meshy2glb">GitHub</a></nav></header>
<main>
<h1>${page.title}</h1>
<p>${page.intro}</p>
<p><a class="action" href="../#format=${page.format}">${page.button}</a></p>
<p class="small">Free, with no account. Your model stays on your device.</p>
<h2>Steps</h2>
<ol>
${page.steps.map(step => `<li>${step}</li>`).join('\n')}
</ol>
<h2>Questions</h2>
${page.facts.map(([question, answer]) => `<h3>${question}</h3>\n<p>${answer}</p>`).join('\n')}
<h2>More</h2>
<ul>
${others.map(other => `<li><a href="${other.slug}.html">${other.link}</a></li>`).join('\n')}
<li><a href="${GUIDE}">User guide</a></li>
</ul>
</main>
<footer><p>meshy2glb is free and open source, and is not affiliated with Meshy AI. Only convert models you own or have permission to use.</p></footer>
</body></html>
`;
}
const renderSitemap = () => `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${[SITE, ...PAGES.map(page => `${SITE}convert/${page.slug}.html`)].map(url => `<url><loc>${url}</loc></url>`).join('\n')}
</urlset>
`;
export const files = () => [...PAGES.map(page => [`convert/${page.slug}.html`, renderPage(page)]), ['sitemap.xml', renderSitemap()]];
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await mkdir(new URL('convert/', root), { recursive: true });
  for (const [path, text] of files()) await writeFile(new URL(path, root), text);
}
