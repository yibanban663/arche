//go:build ignore

// Generates resource_windows_amd64.syso embedding an asInvoker + PerMonitorV2
// Windows application manifest so Windows UAC Installer Detection never blocks
// launching Arche-3.3-Installer-win64.exe with an unnecessary elevation prompt.
//
// Run with: go run gen_manifest_syso.go
package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"os"
)

const manifestXML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity version="3.3.1.0" processorArchitecture="amd64" name="Arche.Installer" type="win32"/>
  <description>Arche 3.3 Installer and Global Website Test Workbench</description>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <dpiAware xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">true/pm</dpiAware>
      <dpiAwareness xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">PerMonitorV2</dpiAwareness>
    </windowsSettings>
  </application>
</assembly>
`

func writeDir(buf *bytes.Buffer, id uint32, offset uint32) {
	// IMAGE_RESOURCE_DIRECTORY (16 bytes): 1 ID entry
	binary.Write(buf, binary.LittleEndian, uint32(0)) // Characteristics
	binary.Write(buf, binary.LittleEndian, uint32(0)) // TimeDateStamp
	binary.Write(buf, binary.LittleEndian, uint16(0)) // MajorVersion
	binary.Write(buf, binary.LittleEndian, uint16(0)) // MinorVersion
	binary.Write(buf, binary.LittleEndian, uint16(0)) // NumberOfNamedEntries
	binary.Write(buf, binary.LittleEndian, uint16(1)) // NumberOfIdEntries
	// IMAGE_RESOURCE_DIRECTORY_ENTRY (8 bytes)
	binary.Write(buf, binary.LittleEndian, id)
	binary.Write(buf, binary.LittleEndian, offset)
}

func main() {
	xmlBytes := []byte(manifestXML)
	var rsrc bytes.Buffer
	// Level 1 (Type = RT_MANIFEST = 24) -> Level 2 at offset 24
	writeDir(&rsrc, 24, 0x80000000|24)
	// Level 2 (Resource ID = 1) -> Level 3 at offset 48
	writeDir(&rsrc, 1, 0x80000000|48)
	// Level 3 (Lang = 1033 en-US) -> Leaf at offset 72
	writeDir(&rsrc, 1033, 72)

	// Leaf IMAGE_RESOURCE_DATA_ENTRY at offset 72 (16 bytes)
	dataOffset := uint32(88)
	binary.Write(&rsrc, binary.LittleEndian, dataOffset)           // OffsetToData (relocated via ADDR32NB)
	binary.Write(&rsrc, binary.LittleEndian, uint32(len(xmlBytes))) // Size
	binary.Write(&rsrc, binary.LittleEndian, uint32(0))            // CodePage
	binary.Write(&rsrc, binary.LittleEndian, uint32(0))            // Reserved

	// Manifest payload at offset 88, 4-byte padded
	rsrc.Write(xmlBytes)
	for rsrc.Len()%4 != 0 {
		rsrc.WriteByte(0)
	}
	rsrcBytes := rsrc.Bytes()

	const (
		coffHdrSize = 20
		secHdrSize  = 40
		relocSize   = 10
	)
	rawDataPtr := uint32(coffHdrSize + secHdrSize)
	relocPtr := rawDataPtr + uint32(len(rsrcBytes))
	symTabPtr := relocPtr + relocSize

	var out bytes.Buffer
	// COFF File Header (20 bytes)
	binary.Write(&out, binary.LittleEndian, uint16(0x8664)) // IMAGE_FILE_MACHINE_AMD64
	binary.Write(&out, binary.LittleEndian, uint16(1))      // NumberOfSections
	binary.Write(&out, binary.LittleEndian, uint32(0))      // TimeDateStamp
	binary.Write(&out, binary.LittleEndian, symTabPtr)      // PointerToSymbolTable
	binary.Write(&out, binary.LittleEndian, uint32(1))      // NumberOfSymbols
	binary.Write(&out, binary.LittleEndian, uint16(0))      // SizeOfOptionalHeader
	binary.Write(&out, binary.LittleEndian, uint16(0x0104)) // Characteristics

	// Section Header ".rsrc" (40 bytes)
	var secName [8]byte
	copy(secName[:], ".rsrc")
	out.Write(secName[:])
	binary.Write(&out, binary.LittleEndian, uint32(0))          // VirtualSize
	binary.Write(&out, binary.LittleEndian, uint32(0))          // VirtualAddress
	binary.Write(&out, binary.LittleEndian, uint32(len(rsrcBytes)))
	binary.Write(&out, binary.LittleEndian, rawDataPtr)         // PointerToRawData
	binary.Write(&out, binary.LittleEndian, relocPtr)           // PointerToRelocations
	binary.Write(&out, binary.LittleEndian, uint32(0))          // PointerToLinenumbers
	binary.Write(&out, binary.LittleEndian, uint16(1))          // NumberOfRelocations
	binary.Write(&out, binary.LittleEndian, uint16(0))          // NumberOfLinenumbers
	binary.Write(&out, binary.LittleEndian, uint32(0x40000040)) // CNT_INITIALIZED_DATA | MEM_READ

	// Section data
	out.Write(rsrcBytes)

	// COFF Relocation (10 bytes): patch DataRVA at offset 72 with ADDR32NB of .rsrc
	binary.Write(&out, binary.LittleEndian, uint32(72))     // VirtualAddress
	binary.Write(&out, binary.LittleEndian, uint32(0))      // SymbolTableIndex (.rsrc)
	binary.Write(&out, binary.LittleEndian, uint16(0x0003)) // IMAGE_REL_AMD64_ADDR32NB

	// COFF Symbol Table (18 bytes): .rsrc section symbol
	out.Write(secName[:])
	binary.Write(&out, binary.LittleEndian, uint32(0)) // Value
	binary.Write(&out, binary.LittleEndian, int16(1))  // SectionNumber (1-based)
	binary.Write(&out, binary.LittleEndian, uint16(0)) // Type
	out.WriteByte(3)                                   // IMAGE_SYM_CLASS_STATIC
	out.WriteByte(0)                                   // NumberOfAuxSymbols

	// COFF String Table (empty = uint32(4))
	binary.Write(&out, binary.LittleEndian, uint32(4))

	if err := os.WriteFile("resource_windows_amd64.syso", out.Bytes(), 0644); err != nil {
		panic(err)
	}
	fmt.Printf("Generated resource_windows_amd64.syso (%d bytes)\n", out.Len())
}
