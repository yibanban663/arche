//go:build ignore

// Generates resource_windows_amd64.syso with:
//   - RT_ICON (3) + RT_GROUP_ICON (14, ID=1): crisp multi-size antialiased Arche Shield app icon
//   - RT_VERSION (16, ID=1): Windows File Properties metadata (Arche 3.3 原刻)
//   - RT_MANIFEST (24, ID=1): asInvoker + PerMonitorV2 DPI manifest (zero UAC prompt, sharp HiDPI)
//
// Run with: go run gen_manifest_syso.go
package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"os"
	"sort"
	"unicode/utf16"
)

const manifestXML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity version="3.3.1.0" processorArchitecture="amd64" name="Arche.Desktop" type="win32"/>
  <description>Arche 3.3 Desktop — True-Blink Browser Isolation Studio</description>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
  <compatibility xmlns="urn:schemas-microsoft-com:compatibility.v1">
    <application>
      <supportedOS Id="{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}"/>
      <supportedOS Id="{1f676c76-80e1-4239-95bb-83d0f6d0da78}"/>
    </application>
  </compatibility>
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <dpiAware xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">true/pm</dpiAware>
      <dpiAwareness xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">PerMonitorV2</dpiAwareness>
    </windowsSettings>
  </application>
</assembly>
`

// ---------- High-DPI Antialiased Arche Shield Icon Renderer ----------

func clamp01(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func smoothstep(edge0, edge1, x float64) float64 {
	t := clamp01((x - edge0) / (edge1 - edge0))
	return t * t * (3 - 2*t)
}

// Signed distance to a rounded rectangle centered at (0,0) with half-size (bx,by) and radius r
func sdRoundedBox(px, py, bx, by, r float64) float64 {
	qx := math.Abs(px) - bx + r
	qy := math.Abs(py) - by + r
	out := math.Hypot(math.Max(qx, 0), math.Max(qy, 0))
	in := math.Min(math.Max(qx, qy), 0)
	return out + in - r
}

// Distance from point (px,py) to line segment (ax,ay)-(bx,by)
func sdSegment(px, py, ax, ay, bx, by float64) float64 {
	pax, pay := px-ax, py-ay
	bax, bay := bx-ax, by-ay
	h := clamp01((pax*bax + pay*bay) / (bax*bax + bay*bay))
	return math.Hypot(pax-bax*h, pay-bay*h)
}

type pt2 struct{ x, y float64 }

var shieldPoly = func() []pt2 {
	// Smooth right-half shield contour from top-center (0,-0.54) to shoulder (0.44,-0.36)
	// down straight side to (0.44,0.02) and quadratic Bezier to bottom tip (0,0.56).
	right := []pt2{}
	// Top crest curve (0,-0.54) -> ctrl (0.20,-0.44) -> (0.44,-0.37)
	for i := 0; i <= 12; i++ {
		t := float64(i) / 12.0
		mt := 1 - t
		x := 2*mt*t*0.22 + t*t*0.44
		y := mt*mt*(-0.54) + 2*mt*t*(-0.43) + t*t*(-0.37)
		right = append(right, pt2{x, y})
	}
	// Right straight side (0.44,-0.37) -> (0.44,0.02)
	for i := 1; i <= 8; i++ {
		t := float64(i) / 8.0
		right = append(right, pt2{0.44, -0.37 + t*0.39})
	}
	// Lower shield curve (0.44,0.02) -> ctrl (0.42,0.38) -> bottom tip (0,0.56)
	for i := 1; i <= 16; i++ {
		t := float64(i) / 16.0
		mt := 1 - t
		x := mt*mt*0.44 + 2*mt*t*0.40
		y := mt*mt*0.02 + 2*mt*t*0.37 + t*t*0.56
		right = append(right, pt2{x, y})
	}
	// Mirror to full closed polygon
	poly := append([]pt2{}, right...)
	for i := len(right) - 2; i >= 1; i-- {
		poly = append(poly, pt2{-right[i].x, right[i].y})
	}
	return poly
}()

// Exact signed distance to the closed shield polygon (negative inside, positive outside)
func sdShield(px, py float64) float64 {
	n := len(shieldPoly)
	minD := 1e9
	inside := false
	for i := 0; i < n; i++ {
		a := shieldPoly[i]
		b := shieldPoly[(i+1)%n]
		d := sdSegment(px, py, a.x, a.y, b.x, b.y)
		if d < minD {
			minD = d
		}
		if (a.y > py) != (b.y > py) && px < (b.x-a.x)*(py-a.y)/(b.y-a.y)+a.x {
			inside = !inside
		}
	}
	if inside {
		return -minD
	}
	return minD
}

func renderIconPNG(size int) []byte {
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	// 4x4 supersampling for crisp sub-pixel antialiasing at all sizes (16px..256px)
	const ss = 4
	invSS := 1.0 / float64(ss)
	invTotal := 1.0 / float64(ss*ss)

	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			var rSum, gSum, bSum, aSum float64
			for sy := 0; sy < ss; sy++ {
				for sx := 0; sx < ss; sx++ {
					u := ((float64(x)+(float64(sx)+0.5)*invSS)/float64(size))*2.0 - 1.0
					v := ((float64(y)+(float64(sy)+0.5)*invSS)/float64(size))*2.0 - 1.0

					// Outer squircle badge
					dBox := sdRoundedBox(u, v, 0.90, 0.90, 0.38)
					if dBox > 0.02 {
						continue
					}
					cov := 1.0 - smoothstep(-0.015, 0.015, dBox)

					// Rich obsidian-navy vertical gradient with subtle cobalt top sheen
					grad := clamp01((v + 0.9) / 1.8)
					cr := 17.0*(1-grad) + 9.0*grad
					cg := 24.0*(1-grad) + 14.0*grad
					cb := 39.0*(1-grad) + 26.0*grad

					// Subtle top-left radial cobalt highlight
					hl := math.Exp(-((u+0.35)*(u+0.35)+(v+0.45)*(v+0.45))*2.2) * 0.28
					cr += (37.0 - cr) * hl
					cg += (99.0 - cg) * hl
					cb += (235.0 - cb) * hl

					// Crisp inner hairline rim
					if dBox > -0.055 && dBox < -0.01 {
						rim := (1.0 - math.Abs(dBox+0.032)/0.024) * 0.26
						cr += (255.0 - cr) * rim
						cg += (255.0 - cg) * rim
						cb += (255.0 - cb) * rim
					}

					// White crisp Arche Shield outline
					dSh := sdShield(u, v)
					stroke := math.Abs(dSh) - 0.058
					if stroke < 0.02 {
						sc := 1.0 - smoothstep(-0.015, 0.015, stroke)
						cr = cr*(1-sc) + 255.0*sc
						cg = cg*(1-sc) + 255.0*sc
						cb = cb*(1-sc) + 255.0*sc
					} else if dSh < 0 {
						// Subtle translucent blue-white glass fill inside shield
						cr += (59.0 - cr) * 0.14
						cg += (130.0 - cg) * 0.14
						cb += (246.0 - cb) * 0.14
					}

					// Crisp cobalt-white checkmark inside shield
					dChk1 := sdSegment(u, v, -0.17, 0.01, -0.04, 0.15)
					dChk2 := sdSegment(u, v, -0.04, 0.15, 0.21, -0.14)
					dChk := math.Min(dChk1, dChk2) - 0.055
					if dChk < 0.02 {
						cc := 1.0 - smoothstep(-0.015, 0.015, dChk)
						cr = cr*(1-cc) + 96.0*cc
						cg = cg*(1-cc) + 165.0*cc
						cb = cb*(1-cc) + 250.0*cc
					}

					rSum += cr * cov
					gSum += cg * cov
					bSum += cb * cov
					aSum += cov
				}
			}
			a := aSum * invTotal
			if a <= 0.001 {
				continue
			}
			img.SetNRGBA(x, y, color.NRGBA{
				R: uint8(math.Round(clamp01((rSum*invTotal)/a/255.0) * 255)),
				G: uint8(math.Round(clamp01((gSum*invTotal)/a/255.0) * 255)),
				B: uint8(math.Round(clamp01((bSum*invTotal)/a/255.0) * 255)),
				A: uint8(math.Round(clamp01(a) * 255)),
			})
		}
	}

	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		panic(err)
	}
	return buf.Bytes()
}

func buildGroupIcon(sizes []int, pngs [][]byte) []byte {
	var buf bytes.Buffer
	// GRPICONDIR (6 bytes)
	binary.Write(&buf, binary.LittleEndian, uint16(0))           // Reserved
	binary.Write(&buf, binary.LittleEndian, uint16(1))           // Type = 1 (Icon)
	binary.Write(&buf, binary.LittleEndian, uint16(len(sizes)))  // Count
	for i, sz := range sizes {
		bSz := byte(sz)
		if sz >= 256 {
			bSz = 0
		}
		buf.WriteByte(bSz)                                           // Width
		buf.WriteByte(bSz)                                           // Height
		buf.WriteByte(0)                                             // ColorCount
		buf.WriteByte(0)                                             // Reserved
		binary.Write(&buf, binary.LittleEndian, uint16(1))           // Planes
		binary.Write(&buf, binary.LittleEndian, uint16(32))          // BitCount
		binary.Write(&buf, binary.LittleEndian, uint32(len(pngs[i]))) // BytesInRes
		binary.Write(&buf, binary.LittleEndian, uint16(i+1))         // nID -> RT_ICON ID
	}
	return buf.Bytes()
}

// ---------- Windows VS_VERSION_INFO Builder ----------

func utf16z(s string) []byte {
	u := utf16.Encode([]rune(s))
	u = append(u, 0)
	var buf bytes.Buffer
	for _, v := range u {
		binary.Write(&buf, binary.LittleEndian, v)
	}
	return buf.Bytes()
}

func pad4(buf *bytes.Buffer) {
	for buf.Len()%4 != 0 {
		buf.WriteByte(0)
	}
}

func makeVerBlock(key string, wType uint16, valLen uint16, value []byte, children [][]byte) []byte {
	var out bytes.Buffer
	// Reserve 6-byte header (wLength, wValueLength, wType)
	binary.Write(&out, binary.LittleEndian, uint16(0))
	binary.Write(&out, binary.LittleEndian, valLen)
	binary.Write(&out, binary.LittleEndian, wType)
	out.Write(utf16z(key))
	if len(value) > 0 || len(children) > 0 {
		pad4(&out)
	}
	if len(value) > 0 {
		out.Write(value)
		if len(children) > 0 {
			pad4(&out)
		}
	}
	for i, ch := range children {
		out.Write(ch)
		if i < len(children)-1 {
			pad4(&out)
		}
	}
	b := out.Bytes()
	binary.LittleEndian.PutUint16(b[0:2], uint16(len(b)))
	return b
}

func makeVerString(key, val string) []byte {
	vb := utf16z(val)
	return makeVerBlock(key, 1, uint16(len(vb)/2), vb, nil)
}

func buildVersionInfo() []byte {
	// VS_FIXEDFILEINFO (52 bytes)
	var ffi bytes.Buffer
	binary.Write(&ffi, binary.LittleEndian, uint32(0xFEEF04BD)) // dwSignature
	binary.Write(&ffi, binary.LittleEndian, uint32(0x00010000)) // dwStrucVersion
	binary.Write(&ffi, binary.LittleEndian, uint32(0x00030003)) // dwFileVersionMS (3.3)
	binary.Write(&ffi, binary.LittleEndian, uint32(0x00010000)) // dwFileVersionLS (1.0)
	binary.Write(&ffi, binary.LittleEndian, uint32(0x00030003)) // dwProductVersionMS (3.3)
	binary.Write(&ffi, binary.LittleEndian, uint32(0x00010000)) // dwProductVersionLS (1.0)
	binary.Write(&ffi, binary.LittleEndian, uint32(0x0000003F)) // dwFileFlagsMask
	binary.Write(&ffi, binary.LittleEndian, uint32(0))          // dwFileFlags
	binary.Write(&ffi, binary.LittleEndian, uint32(0x00040004)) // dwFileOS (VOS_NT_WINDOWS32)
	binary.Write(&ffi, binary.LittleEndian, uint32(1))          // dwFileType (VFT_APP)
	binary.Write(&ffi, binary.LittleEndian, uint32(0))          // dwFileSubtype
	binary.Write(&ffi, binary.LittleEndian, uint32(0))          // dwFileDateMS
	binary.Write(&ffi, binary.LittleEndian, uint32(0))          // dwFileDateLS

	strTable := makeVerBlock("040904b0", 1, 0, nil, [][]byte{
		makeVerString("CompanyName", "Arche Security"),
		makeVerString("FileDescription", "Arche 3.3 原刻 — 零适配浏览器隔离桌面客户端"),
		makeVerString("FileVersion", "3.3.1.0"),
		makeVerString("InternalName", "ArcheDesktop"),
		makeVerString("OriginalFilename", "Arche-3.3-Installer-win64.exe"),
		makeVerString("ProductName", "Arche 3.3 原刻"),
		makeVerString("ProductVersion", "3.3.1"),
	})
	sfi := makeVerBlock("StringFileInfo", 1, 0, nil, [][]byte{strTable})

	var tr bytes.Buffer
	binary.Write(&tr, binary.LittleEndian, uint16(0x0409)) // en-US
	binary.Write(&tr, binary.LittleEndian, uint16(0x04B0)) // Unicode
	varChild := makeVerBlock("Translation", 0, 4, tr.Bytes(), nil)
	vfi := makeVerBlock("VarFileInfo", 1, 0, nil, [][]byte{varChild})

	return makeVerBlock("VS_VERSION_INFO", 0, uint16(ffi.Len()), ffi.Bytes(), [][]byte{sfi, vfi})
}

// ---------- Generic Multi-Resource Windows AMD64 COFF (.syso) Builder ----------

type resEntry struct {
	resType uint32
	resID   uint32
	langID  uint32
	data    []byte
}

func writeResDirHeader(buf *bytes.Buffer, idCount int) {
	binary.Write(buf, binary.LittleEndian, uint32(0))
	binary.Write(buf, binary.LittleEndian, uint32(0))
	binary.Write(buf, binary.LittleEndian, uint16(0))
	binary.Write(buf, binary.LittleEndian, uint16(0))
	binary.Write(buf, binary.LittleEndian, uint16(0))
	binary.Write(buf, binary.LittleEndian, uint16(idCount))
}

func buildRsrcCOFF(entries []resEntry) []byte {
	// Group by resType -> resID (both sorted ascending as required by Windows PE loader)
	typeMap := map[uint32][]resEntry{}
	var types []uint32
	for _, e := range entries {
		if _, ok := typeMap[e.resType]; !ok {
			types = append(types, e.resType)
		}
		typeMap[e.resType] = append(typeMap[e.resType], e)
	}
	sort.Slice(types, func(i, j int) bool { return types[i] < types[j] })
	for _, t := range types {
		list := typeMap[t]
		sort.Slice(list, func(i, j int) bool { return list[i].resID < list[j].resID })
		typeMap[t] = list
	}

	// Calculate exact section layout offsets
	// Level 1: 16 + 8*len(types)
	l1Size := 16 + 8*len(types)
	// Level 2: one directory per type
	l2Offsets := map[uint32]uint32{}
	cur := uint32(l1Size)
	for _, t := range types {
		l2Offsets[t] = cur
		cur += uint32(16 + 8*len(typeMap[t]))
	}
	// Level 3: one directory per entry (1 lang each)
	totalEntries := len(entries)
	l3Offsets := make([]uint32, totalEntries)
	for i := 0; i < totalEntries; i++ {
		l3Offsets[i] = cur
		cur += 24 // 16 + 8*1
	}
	// Leaf IMAGE_RESOURCE_DATA_ENTRY (16 bytes each)
	leafOffsets := make([]uint32, totalEntries)
	for i := 0; i < totalEntries; i++ {
		leafOffsets[i] = cur
		cur += 16
	}
	// Raw payloads (4-byte aligned)
	ordered := make([]resEntry, 0, totalEntries)
	for _, t := range types {
		ordered = append(ordered, typeMap[t]...)
	}
	dataOffsets := make([]uint32, totalEntries)
	for i, e := range ordered {
		dataOffsets[i] = cur
		sz := uint32(len(e.data))
		for sz%4 != 0 {
			sz++
		}
		cur += sz
	}

	// Emit .rsrc bytes
	var rsrc bytes.Buffer
	// Level 1
	writeResDirHeader(&rsrc, len(types))
	for _, t := range types {
		binary.Write(&rsrc, binary.LittleEndian, t)
		binary.Write(&rsrc, binary.LittleEndian, uint32(0x80000000)|l2Offsets[t])
	}
	// Level 2
	idx := 0
	for _, t := range types {
		list := typeMap[t]
		writeResDirHeader(&rsrc, len(list))
		for _, e := range list {
			binary.Write(&rsrc, binary.LittleEndian, e.resID)
			binary.Write(&rsrc, binary.LittleEndian, uint32(0x80000000)|l3Offsets[idx])
			idx++
		}
	}
	// Level 3
	for i, e := range ordered {
		writeResDirHeader(&rsrc, 1)
		binary.Write(&rsrc, binary.LittleEndian, e.langID)
		binary.Write(&rsrc, binary.LittleEndian, leafOffsets[i])
	}
	// Leaf entries + track relocation offsets
	relocAddrs := make([]uint32, totalEntries)
	for i, e := range ordered {
		relocAddrs[i] = uint32(rsrc.Len()) // Offset of DataRVA field inside .rsrc
		binary.Write(&rsrc, binary.LittleEndian, dataOffsets[i])
		binary.Write(&rsrc, binary.LittleEndian, uint32(len(e.data)))
		binary.Write(&rsrc, binary.LittleEndian, uint32(0))
		binary.Write(&rsrc, binary.LittleEndian, uint32(0))
	}
	// Payloads
	for _, e := range ordered {
		rsrc.Write(e.data)
		pad4(&rsrc)
	}
	rsrcBytes := rsrc.Bytes()

	const (
		coffHdrSize = 20
		secHdrSize  = 40
	)
	rawDataPtr := uint32(coffHdrSize + secHdrSize)
	relocPtr := rawDataPtr + uint32(len(rsrcBytes))
	symTabPtr := relocPtr + uint32(10*len(relocAddrs))

	var out bytes.Buffer
	// COFF Header
	binary.Write(&out, binary.LittleEndian, uint16(0x8664)) // AMD64
	binary.Write(&out, binary.LittleEndian, uint16(1))      // 1 section
	binary.Write(&out, binary.LittleEndian, uint32(0))
	binary.Write(&out, binary.LittleEndian, symTabPtr)
	binary.Write(&out, binary.LittleEndian, uint32(1))
	binary.Write(&out, binary.LittleEndian, uint16(0))
	binary.Write(&out, binary.LittleEndian, uint16(0x0104))

	// Section Header ".rsrc"
	var secName [8]byte
	copy(secName[:], ".rsrc")
	out.Write(secName[:])
	binary.Write(&out, binary.LittleEndian, uint32(0))
	binary.Write(&out, binary.LittleEndian, uint32(0))
	binary.Write(&out, binary.LittleEndian, uint32(len(rsrcBytes)))
	binary.Write(&out, binary.LittleEndian, rawDataPtr)
	binary.Write(&out, binary.LittleEndian, relocPtr)
	binary.Write(&out, binary.LittleEndian, uint32(0))
	binary.Write(&out, binary.LittleEndian, uint16(len(relocAddrs)))
	binary.Write(&out, binary.LittleEndian, uint16(0))
	binary.Write(&out, binary.LittleEndian, uint32(0x40000040))

	out.Write(rsrcBytes)

	// Relocations (ADDR32NB against symbol 0 ".rsrc")
	for _, addr := range relocAddrs {
		binary.Write(&out, binary.LittleEndian, addr)
		binary.Write(&out, binary.LittleEndian, uint32(0))
		binary.Write(&out, binary.LittleEndian, uint16(0x0003))
	}

	// Symbol table: ".rsrc"
	out.Write(secName[:])
	binary.Write(&out, binary.LittleEndian, uint32(0))
	binary.Write(&out, binary.LittleEndian, int16(1))
	binary.Write(&out, binary.LittleEndian, uint16(0))
	out.WriteByte(3) // STATIC
	out.WriteByte(0)
	binary.Write(&out, binary.LittleEndian, uint32(4)) // empty string table

	return out.Bytes()
}

func main() {
	sizes := []int{16, 32, 48, 64, 256}
	pngs := make([][]byte, len(sizes))
	var entries []resEntry
	for i, sz := range sizes {
		pngs[i] = renderIconPNG(sz)
		entries = append(entries, resEntry{
			resType: 3, // RT_ICON
			resID:   uint32(i + 1),
			langID:  1033,
			data:    pngs[i],
		})
	}
	// Save 256px preview if ARCHE_DUMP_ICON is set
	if p := os.Getenv("ARCHE_DUMP_ICON"); p != "" {
		_ = os.WriteFile(p, pngs[len(pngs)-1], 0644)
	}
	entries = append(entries,
		resEntry{resType: 14, resID: 1, langID: 1033, data: buildGroupIcon(sizes, pngs)}, // RT_GROUP_ICON
		resEntry{resType: 16, resID: 1, langID: 1033, data: buildVersionInfo()},           // RT_VERSION
		resEntry{resType: 24, resID: 1, langID: 1033, data: []byte(manifestXML)},          // RT_MANIFEST
	)
	syso := buildRsrcCOFF(entries)
	if err := os.WriteFile("resource_windows_amd64.syso", syso, 0644); err != nil {
		panic(err)
	}
	fmt.Printf("Generated resource_windows_amd64.syso (%d bytes, %d resources: icons+version+manifest)\n", len(syso), len(entries))
}
